import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export const workDir = (): string => process.env.BAMBU_WORK_DIR || path.join(os.homedir(), ".bambu-mcp", "work");
export const downloadsDir = (): string => process.env.BAMBU_DOWNLOAD_DIR ? path.resolve(process.env.BAMBU_DOWNLOAD_DIR) : path.join(workDir(), "downloads");

const RESERVED = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$)$/i;

// A bare file name that is safe on Linux, macOS and Windows alike (checked on every host).
export function safeFileName(name: string): string {
  const bad = (why: string): never => { throw new Error(`Unsafe file name: ${why}`); };
  if (!name || name === "." || name === "..") bad("empty or dot name");
  if (Buffer.byteLength(name) > 200) bad("longer than 200 bytes");
  if (/[\/\\:<>"|?*\u0000-\u001f\u007f]/.test(name)) bad("contains a separator, colon or control character");
  if (/[. ]$/.test(name)) bad("ends with a dot or space");
  if (RESERVED.test(name.split(".")[0].trimEnd())) bad("reserved Windows device name");
  return name;
}

// realpath of the longest existing prefix of p, with the not-yet-existing tail re-appended.
function realish(p: string): string {
  const tail: string[] = [];
  let cur = path.resolve(p);
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...tail.reverse()); } catch {}
    const up = path.dirname(cur);
    if (up === cur) return path.join(cur, ...tail.reverse());
    tail.push(path.basename(cur));
    cur = up;
  }
}

export function insideDir(root: string, p: string): boolean {
  const rel = path.relative(realish(root), realish(p));
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

export async function writeFileAtomic(
  dest: string,
  write: (tmp: string) => Promise<void>,
  opts: { replace: boolean },
): Promise<string> {
  let st: fs.Stats | undefined;
  try { st = await fs.promises.lstat(dest); } catch {}
  if (st && !st.isFile()) throw new Error(`${dest} is not a regular file`);
  if (st && !opts.replace) throw new Error(`${dest} already exists`);
  const tmp = `${dest}.part-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  try {
    await write(tmp);
    if (opts.replace) await fs.promises.rename(tmp, dest);
    else { await fs.promises.link(tmp, dest); await fs.promises.unlink(tmp); }
    return dest;
  } catch (e) {
    await fs.promises.unlink(tmp).catch(() => {});
    throw e;
  }
}

export function realFileWithExt(p: string, exts: string[]): string {
  const real = fs.realpathSync(p);
  if (!fs.statSync(real).isFile()) throw new Error(`${p} is not a regular file`);
  const ext = path.extname(real).toLowerCase();
  if (!exts.includes(ext)) throw new Error(`Only ${exts.join(", ")} files are allowed. Got: ${ext || "(none)"}`);
  return real;
}

export function resolveOutDir(outDir: string | undefined, defaultSub: string): string {
  const p = path.resolve(outDir ?? path.join(workDir(), defaultSub));
  if (!insideDir(workDir(), p)) throw new Error(`out_dir must be under ${workDir()}`);
  return p;
}

// Slice output goes anywhere, but not where the slicer settings live and not into a path that could break the command line.
// Returns the resolved path: callers must use it, so the path that was checked is the path that is used.
export function checkSliceOutDir(dir: string, presetDir: string): string {
  if (/[;\r\n\u0000]/.test(dir)) throw new Error("out_dir must not contain ';' or line breaks");
  const p = path.resolve(dir);
  if (insideDir(presetDir, p)) throw new Error(`out_dir must not be inside the preset folder ${presetDir}`);
  return p;
}

// Last segment of a server-supplied name, split on / and \ only (path.basename would read "a:" as a drive on Windows).
export const lastSegment = (name: string): string => name.split(/[\\/]/).pop() ?? "";
