import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { randomBytes } from "crypto";
import type { AppConfig, PrinterConfig } from "./types.js";

const CONFIG_DIR =
  process.env.BAMBU_MCP_CONFIG_DIR || path.join(os.homedir(), ".bambu-mcp");
const CONFIG_FILE = path.join(CONFIG_DIR, "printers.json");

export function getConfigPath(): string {
  return CONFIG_FILE;
}

// Messages are fixed strings or an error code, never err.message: V8's JSON SyntaxError quotes part of the file (access codes).
export class ConfigReadError extends Error {
  constructor(detail: string) {
    super(`${CONFIG_FILE}: ${detail}`);
    this.name = "ConfigReadError";
  }
}

export function loadConfig(): AppConfig {
  let data: string;
  try {
    data = fs.readFileSync(CONFIG_FILE, "utf-8");
  } catch (err: any) {
    if (err?.code === "ENOENT") return { printers: [] };
    throw new ConfigReadError(`could not be read (${typeof err?.code === "string" ? err.code : "unknown error"})`);
  }
  let parsed: any;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new ConfigReadError("is not valid JSON");
  }
  if (!parsed || !Array.isArray(parsed.printers)) throw new ConfigReadError("has no \"printers\" list");
  return parsed;
}

// A failed chmod must fail the save on POSIX rather than leave the secrets file with weaker modes; Windows has no such modes.
function secureChmod(p: string, mode: number): void {
  try { fs.chmodSync(p, mode); } catch (err) { if (process.platform !== "win32") throw err; }
}

export function saveConfig(config: AppConfig): void {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  secureChmod(CONFIG_DIR, 0o700);
  // Random name and "wx": never reuse or follow a file or symlink that already sits at the temp path.
  const tmp = `${CONFIG_FILE}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(config, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, CONFIG_FILE);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  secureChmod(CONFIG_FILE, 0o600);
}

export function addPrinterToConfig(printer: PrinterConfig): void {
  const config = loadConfig();
  const existing = config.printers.findIndex((p) => p?.id === printer.id);
  if (existing >= 0) {
    config.printers[existing] = printer;
  } else {
    config.printers.push(printer);
  }
  saveConfig(config);
}

export function removePrinterFromConfig(id: string): boolean {
  const config = loadConfig();
  const idx = config.printers.findIndex((p) => p?.id === id);
  if (idx < 0) return false;
  config.printers.splice(idx, 1);
  saveConfig(config);
  return true;
}
