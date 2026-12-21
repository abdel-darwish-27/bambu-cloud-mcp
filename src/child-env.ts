import * as fs from "fs";
import * as os from "os";
import * as path from "path";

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
