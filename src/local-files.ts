import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export const workDir = (): string => process.env.BAMBU_WORK_DIR || path.join(os.homedir(), ".bambu-mcp", "work");
export const downloadsDir = (): string => path.join(workDir(), "downloads");

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

// A bare file name that is safe on Linux, macOS and Windows alike (checked on every host).
export function safeFileName(name: string): string {
  const bad = (why: string): never => { throw new Error(`Unsafe file name: ${why}`); };
  if (!name || name === "." || name === "..") bad("empty or dot name");
  if (Buffer.byteLength(name) > 255) bad("longer than 255 bytes");
  if (/[\/\\:\u0000-\u001f\u007f]/.test(name)) bad("contains a separator, colon or control character");
  if (/[. ]$/.test(name)) bad("ends with a dot or space");
  if (RESERVED.test(name.split(".")[0])) bad("reserved Windows device name");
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
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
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
