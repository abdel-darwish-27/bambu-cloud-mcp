import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { isIPv4 } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { connect } from "node:tls";
import { fileURLToPath } from "node:url";
import { inspectionProfile } from "./bed-inspection-models.js";
import { resolveStudio } from "./studio.js";
import type { PrinterConfig } from "./types.js";

export const helperPath = (platform: NodeJS.Platform = process.platform) =>
  fileURLToPath(new URL(platform === "win32" ? "../agent/bambu_preview.exe" : "../agent/bambu_preview", import.meta.url));
const maxBytes = 8 * 1024 * 1024;

function localTarget(config: PrinterConfig): boolean {
  return isIPv4(config.host) &&
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(config.host) &&
    typeof config.accessCode === "string" && /^[A-Za-z0-9]{1,64}$/.test(config.accessCode);
}

export function previewTarget(config: PrinterConfig): boolean {
  return inspectionProfile(config.serialNumber).model === "X2D" && localTarget(config);
}

// Only the viewer can opt in to trying a model with no confirmed preview support.
export function watchTarget(config: PrinterConfig, experimental = false): boolean {
  if (experimental !== true) return previewTarget(config);
  return typeof config.serialNumber === "string" && /^[A-Z0-9]{15}$/.test(config.serialNumber) && localTarget(config);
}

// Port 6000 omits the chain. Compare its leaf with the printer's CA-verified MQTT
// certificate before passing a LAN code to the plugin's separate connection.
async function verify(config: PrinterConfig, ca: Buffer, signal?: AbortSignal): Promise<void> {
  const peer = (port: number, pin?: Buffer) => new Promise<Buffer>((resolve, reject) => {
    signal?.throwIfAborted();
    const socket = connect({
      host: config.host, port, ca, rejectUnauthorized: !pin,
      checkServerIdentity: (_, cert) => cert.subject.CN === config.serialNumber ? undefined : new Error(),
    }, () => {
      const raw = socket.getPeerCertificate().raw;
      if (raw && (!pin || pin.equals(raw))) resolve(raw);
      else reject(new Error());
      socket.destroy();
    });
    const cancel = () => socket.destroy(new Error());
    signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, 4000);
    socket.once("error", reject);
    socket.once("close", () => { clearTimeout(timer); signal?.removeEventListener("abort", cancel); reject(new Error()); });
  });
  await peer(6000, await peer(8883));
}

/** The networking plugin the helper loads and the printer CA, or null where unsupported or unsafe. */
export function previewPaths(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
  home = homedir(), exists: (p: string) => boolean = existsSync): { plugin: string; ca: string } | null {
  let plugin = env.BAMBU_PREVIEW_PLUGIN, ca = env.BAMBU_PREVIEW_CA;
  if (platform === "win32") {
    const studio = resolveStudio(env, home, undefined, existsSync, platform);
    plugin ||= win32.join(studio.configDir, "plugins", "bambu_networking.dll");
    ca ||= win32.join(win32.dirname(studio.bin), "resources", "cert", "printer.cer");
    // LoadLibraryExW needs a full drive or UNC path; ';' would split the child's PATH
    return /^([a-z]:[\\/]|\\\\)/i.test(plugin) && !plugin.includes(";") && win32.isAbsolute(ca) ? { plugin, ca } : null;
  }
  const mac = platform === "darwin";
  if (!mac && platform !== "linux") return null;
  plugin ||= mac
    ? posix.join(home, "Library/Application Support/BambuStudio/plugins/libbambu_networking.dylib")
    : posix.join(home, ".var/app/com.bambulab.BambuStudio/config/BambuStudio/plugins/libbambu_networking.so");
  // Linux: the printer CA ships inside the Bambu Studio Flatpak (user install first, then system)
  const flatpakCa = (root: string) => posix.join(root, "app/com.bambulab.BambuStudio/current/active/files/share/BambuStudio/cert/printer.cer");
  ca ||= mac ? "/Applications/BambuStudio.app/Contents/Resources/cert/printer.cer"
    : [flatpakCa(posix.join(home, ".local/share/flatpak")), flatpakCa("/var/lib/flatpak")].find(p => exists(p)) ?? "";
  // ':' would split LD_LIBRARY_PATH
  return posix.isAbsolute(plugin) && !plugin.includes(":") && posix.isAbsolute(ca) ? { plugin, ca } : null;
}

/** The helper's whole environment: a throwaway profile, and the plugin's folder for its dependencies. */
export function previewEnv(plugin: string, profile: string, platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (platform !== "win32") return { HOME: profile, LD_LIBRARY_PATH: posix.dirname(plugin) };
  const root = env.SystemRoot || "C:\\Windows";
  return { USERPROFILE: profile, HOME: profile, TEMP: profile, TMP: profile, SystemRoot: root,
    PATH: `${win32.dirname(plugin)};${win32.join(root, "System32")}` };
}

export function readPreview(config: PrinterConfig, plugin: string, profile: string, helper = helperPath()): Promise<Buffer | null> {
  return new Promise(resolve => {
    const env = previewEnv(plugin, profile);
    const child = execFile(helper, [plugin, profile], {
      cwd: profile, env, timeout: 22000, killSignal: "SIGKILL", maxBuffer: maxBytes, encoding: "buffer",
    }, (err, data) => resolve(err ? null : data));
    child.stdin?.on("error", () => { child.kill("SIGKILL"); });
    child.stdin?.end(config.host + "\n" + config.accessCode + "\n");
  });
}

export function validPreview(data: Buffer | null): boolean {
  return !!data && data.length >= 100 && data.length <= maxBytes &&
    data.readUInt16BE(0) === 0xffd8 && data.readUInt16BE(data.length - 2) === 0xffd9;
}

export async function capturePreview(config: PrinterConfig): Promise<Buffer | null> {
  const paths = previewTarget(config) ? previewPaths() : null;
  if (!paths) return null;
  const { plugin, ca } = paths;
  await verify(config, readFileSync(ca));
  const profile = mkdtempSync(join(tmpdir(), "bambu-preview-"));
  try {
    const data = await readPreview(config, plugin, profile);
    return validPreview(data) ? data : null;
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}

/** One outstanding read on a disposable helper. Never put the LAN code in argv or the environment. */
export async function* watchHelper(config: PrinterConfig, plugin: string, profile: string,
  signal: AbortSignal, helper = helperPath(), readMs = 6000): AsyncGenerator<Buffer> {
  signal.throwIfAborted();
  const child = spawn(helper, [plugin, profile, "--watch"], {
    cwd: profile, env: previewEnv(plugin, profile), stdio: ["pipe", "pipe", "ignore"],
  });
  const kill = () => { child.kill("SIGKILL"); };
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  child.on("error", () => child.stdout.destroy());
  child.stdin.on("error", kill);
  let timer: NodeJS.Timeout | undefined;
  const cancel = () => {
    child.stdin.end();
    clearTimeout(timer);
    timer = setTimeout(kill, 500);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    child.stdin.write(config.host + "\n" + config.accessCode + "\nnext\n");
    timer = setTimeout(kill, 22000); // includes cold plugin startup
    const header = Buffer.alloc(4);
    let part = header, offset = 0;
    for await (const chunk of child.stdout) {
      let pos = 0;
      while (pos < chunk.length) {
        const n = chunk.copy(part, offset, pos);
        pos += n;
        offset += n;
        if (offset !== part.length) continue;
        offset = 0;
        if (part === header) {
          const size = header.readUInt32BE();
          if (size < 100 || size > maxBytes) throw new Error("Invalid preview length");
          part = Buffer.allocUnsafe(size);
        } else {
          clearTimeout(timer);
          if (pos !== chunk.length || !validPreview(part)) throw new Error("Invalid preview");
          if (signal.aborted) return;
          yield part;
          if (signal.aborted) return;
          part = header;
          child.stdin.write("next\n");
          timer = setTimeout(kill, readMs);
        }
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    await closed;
    clearTimeout(timer);
  }
}

export async function* watchFrames(config: PrinterConfig, signal: AbortSignal, experimental = false): AsyncGenerator<Buffer> {
  const paths = watchTarget(config, experimental) ? previewPaths() : null;
  if (!paths) throw new Error("Preview unavailable");
  await verify(config, readFileSync(paths.ca), signal);
  signal.throwIfAborted();
  const profile = mkdtempSync(join(tmpdir(), "bambu-preview-"));
  try {
    yield* watchHelper(config, paths.plugin, profile, signal);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}
