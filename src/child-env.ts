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
  const dir = path.join(process.env.BAMBU_MCP_CONFIG_DIR || path.join(os.homedir(), ".bambu-mcp"), "tmp");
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
