import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { posix, resolve, win32 } from "node:path";
import type { ConnectionOptions } from "node:tls";
import { fileURLToPath } from "node:url";
import { resolveStudio } from "./studio.js";

// Bambu's printer CAs (BBL CA, BBL CA2 RSA, BBL CA2 ECC): a copy of Studio's resources/cert/printer.cer.
const BUNDLED = fileURLToPath(new URL("../certs/bambu-printer-ca.pem", import.meta.url));
const FLATPAK_CA = "app/com.bambulab.BambuStudio/current/active/files/share/BambuStudio/cert/printer.cer";

/** Where the printer CA may be, most specific first; the bundled copy is always last. */
export function printerCaCandidates(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
  home = homedir()): string[] {
  const p = platform === "win32" ? win32 : posix;
  const list: string[] = [];
  if (env.BAMBU_PRINTER_CA) list.push(env.BAMBU_PRINTER_CA);
  if (env.BAMBU_STUDIO_RESOURCES) list.push(p.join(env.BAMBU_STUDIO_RESOURCES, "cert", "printer.cer"));
  if (platform === "darwin") {
    for (const root of ["/Applications", p.join(home, "Applications")]) list.push(p.join(root, "BambuStudio.app/Contents/Resources/cert/printer.cer"));
  } else if (platform === "win32") {
    list.push(p.join(p.dirname(resolveStudio(env, home, undefined, existsSync, platform).bin), "resources", "cert", "printer.cer"));
  } else if (platform === "linux") {
    // studioResources' AppImage cache: one "<size>-<mtime>" folder per AppImage seen, newest AppImage first
    const cache = p.join(home, ".bambu-mcp", "studio-res");
    let dirs: string[] = [];
    try { dirs = readdirSync(cache).filter((d) => /^\d+-\d+$/.test(d)); } catch {}
    dirs.sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
    list.push(...dirs.map((d) => p.join(cache, d, "squashfs-root/resources/cert/printer.cer")));
    list.push(p.join("/var/lib/flatpak", FLATPAK_CA), p.join(home, ".local/share/flatpak", FLATPAK_CA));
  }
  list.push(BUNDLED);
  return list;
}

/** The first candidate that holds a certificate, as an absolute path (helpers may run from another folder). */
export function printerCaPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
  home = homedir()): string {
  const found = printerCaCandidates(env, platform, home).find((f, i) => {
    let usable = false;
    try { usable = readFileSync(f, "utf8").includes("-----BEGIN CERTIFICATE-----"); } catch {}
    if (!usable && i === 0 && env.BAMBU_PRINTER_CA) {
      console.error(`WARNING: BAMBU_PRINTER_CA=${f} is missing or holds no certificate; using the next printer CA found.`);
    }
    return usable;
  });
  if (!found) throw new Error(`Bambu printer CA not found; the bundled copy should be at ${BUNDLED}. Set BAMBU_PRINTER_CA to Bambu Studio's cert/printer.cer.`);
  return resolve(found);
}

/** The CA files to trust: the one found first, plus the bundled copy, in case that file predates a newer Bambu CA. */
export function printerCaFiles(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
  home = homedir(), bundled = BUNDLED): string[] {
  return [...new Set([printerCaPath(env, platform, home), resolve(bundled)])];
}

/** True when BAMBU_TLS_INSECURE=1, logging the warning every time it is asked. */
export function insecureTls(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.BAMBU_TLS_INSECURE !== "1") return false;
  console.error("WARNING: printer TLS verification is OFF (BAMBU_TLS_INSECURE=1); the access code can be intercepted on this network.");
  return true;
}

/** TLS options for a printer's MQTT and FTPS: Bambu's CA, and the certificate's CN must be the printer's serial. */
export function printerTlsOptions(serial: string, env: NodeJS.ProcessEnv = process.env, bundled = BUNDLED): ConnectionOptions {
  if (insecureTls(env)) return { rejectUnauthorized: false };
  if (!serial) {
    throw new Error("Printer serial number is required to verify the printer's certificate. Set it with add_printer, or set BAMBU_TLS_INSECURE=1 to skip verification.");
  }
  return {
    ca: printerCaFiles(env, process.platform, homedir(), bundled).map((f) => readFileSync(f)),
    rejectUnauthorized: true,
    checkServerIdentity: (_host, cert) => cert.subject?.CN === serial ? undefined
      : new Error(`Printer certificate is for "${cert.subject?.CN}", expected serial ${serial}. If this really is your printer, report it; BAMBU_TLS_INSECURE=1 skips verification.`),
  };
}

export function tlsFailureHint(err: Error & { code?: string }): string {
  return /^(ERR_TLS|UNABLE_TO|SELF_SIGNED|CERT_|DEPTH_ZERO)/.test(err.code ?? "")
    ? `${err.message} (TLS verification failed; set BAMBU_TLS_INSECURE=1 only if you trust this network)`
    : err.message;
}
