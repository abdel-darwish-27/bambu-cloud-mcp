import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { whichOnPath } from "./studio.js";

/**
 * A private, empty working folder for child processes. MCP clients start the server in the open
 * project folder, and a child (Python's `import PIL`, a bare `curl` on Windows) would otherwise
 * pick up files planted there.
 */
export function privateCwd(): string {
  // a relative base would put the "private" folder inside the working folder: anchor it at the home folder
  const dir = path.resolve(os.homedir(), process.env.BAMBU_MCP_CONFIG_DIR || ".bambu-mcp", "tmp");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
  return dir;
}

/**
 * The program to start for curl or ffmpeg. On Windows a bare name is looked up in the current
 * directory first, so use the absolute .exe from PATH (never a .bat/.cmd); elsewhere the name is fine.
 */
export function toolPath(name: "curl" | "ffmpeg", env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return name;
  const p = whichOnPath(`${name}.exe`, env, "win32");
  if (!p) throw new Error(`${name}.exe not found on PATH`);
  return p;
}

/** For a Python helper that starts ffmpeg: the same ffmpeg the server would start (absolute on Windows), or nothing if none is found. */
export function ffmpegEnv(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): { BAMBU_FFMPEG?: string } {
  try { return { BAMBU_FFMPEG: toolPath("ffmpeg", env, platform) }; } catch { return {}; }
}

/**
 * Runs curl with args that end in "-w \n%{http_code} %{content_type}" and splits the reply. A failed
 * request, including a missing curl.exe on Windows, is { status: 0 }, never a rejection.
 */
export function curlRequest(args: string[], maxBytes: number, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Promise<{ status: number; body: Buffer; type: string }> {
  return new Promise((resolve) => {
    let bin: string;
    try { bin = toolPath("curl", env, platform); } catch (e) { return resolve({ status: 0, body: Buffer.from((e as Error).message), type: "" }); }
    execFile(bin, args, { encoding: "buffer", cwd: privateCwd(), maxBuffer: maxBytes }, (_e, stdout) => {
      const buf = stdout as unknown as Buffer;
      const nl = buf.lastIndexOf(0x0a);
      const tail = buf.subarray(nl + 1).toString().split(" ");
      resolve({ status: parseInt(tail[0] || "0", 10), type: (tail[1] || "").split(";")[0], body: buf.subarray(0, nl) });
    });
  });
}
