import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { safeFileName, writeFileAtomic, insideDir, realFileWithExt, resolveOutDir, checkSliceOutDir, workDir, downloadsDir, lastSegment } from "../dist/local-files.js";

const canSymlink = (() => {
  try {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "sl-"));
    fs.symlinkSync(d, path.join(d, "l"));
    return true;
  } catch { return false; }
})();
const symlinkTest = (name, fn) => test(name, { skip: !canSymlink && "cannot create symlinks here" }, fn);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "lf-"));
const parts = (d) => fs.readdirSync(d).filter((f) => f.includes(".part-"));

test("safeFileName accepts normal names", () => {
  for (const n of ["model.3mf", "立方体.stl", "a b (1).gcode"]) assert.equal(safeFileName(n), n);
});

test("safeFileName rejects path and Windows-hostile names", () => {
  for (const n of ["", ".", "..", "a/b", "a\\b", "C:x", "a:b", "CON.3mf", "lpt1", "a.3mf.", "a.3mf ", "x\u0000y", "x\ny", "a".repeat(201), "CON .3mf", "COM0.stl", "LPT\u00b9", "CONOUT$", "a<b", "a|b", "a?b", "a*b", 'a"b', "a>b"])
    assert.throws(() => safeFileName(n), /Unsafe file name/, JSON.stringify(n));
});

test("writeFileAtomic writes via tmp and renames", async () => {
  const d = tmp(), dest = path.join(d, "o.txt");
  const r = await writeFileAtomic(dest, (t) => fs.promises.writeFile(t, "hi"), { replace: false });
  assert.equal(r, dest);
  assert.equal(fs.readFileSync(dest, "utf8"), "hi");
  assert.deepEqual(parts(d), []);
});

test("writeFileAtomic leaves an existing file untouched when the writer fails", async () => {
  const d = tmp(), dest = path.join(d, "o.txt");
  fs.writeFileSync(dest, "old");
  await assert.rejects(writeFileAtomic(dest, async (t) => { fs.writeFileSync(t, "x"); throw new Error("550"); }, { replace: true }), /550/);
  assert.equal(fs.readFileSync(dest, "utf8"), "old");
  assert.deepEqual(parts(d), []);
});

test("writeFileAtomic refuses to overwrite without replace", async () => {
  const d = tmp(), dest = path.join(d, "o.txt");
  fs.writeFileSync(dest, "old");
  await assert.rejects(writeFileAtomic(dest, (t) => fs.promises.writeFile(t, "new"), { replace: false }), /already exists/);
  assert.equal(fs.readFileSync(dest, "utf8"), "old");
  assert.deepEqual(parts(d), []);
});

test("writeFileAtomic replaces a regular file when replace is true", async () => {
  const d = tmp(), dest = path.join(d, "o.txt");
  fs.writeFileSync(dest, "old");
  await writeFileAtomic(dest, (t) => fs.promises.writeFile(t, "new"), { replace: true });
  assert.equal(fs.readFileSync(dest, "utf8"), "new");
});

symlinkTest("writeFileAtomic never follows or replaces a symlink or directory", async () => {
  const d = tmp(), victim = path.join(d, "victim.txt"), link = path.join(d, "link"), dir = path.join(d, "dir");
  fs.writeFileSync(victim, "keep");
  fs.symlinkSync(victim, link);
  fs.mkdirSync(dir);
  const w = (t) => fs.promises.writeFile(t, "evil");
  await assert.rejects(writeFileAtomic(link, w, { replace: true }));
  assert.equal(fs.readFileSync(victim, "utf8"), "keep");
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  await assert.rejects(writeFileAtomic(dir, w, { replace: true }));
  assert.ok(fs.lstatSync(dir).isDirectory());
  assert.deepEqual(parts(d), []);
});

symlinkTest("insideDir", () => {
  const root = fs.realpathSync(tmp()), out = tmp();
  assert.equal(insideDir(root, path.join(root, "a/b")), true);
  assert.equal(insideDir(root, root), true);
  assert.equal(insideDir(root, path.join(root, "../x")), false);
  assert.equal(insideDir(root, path.join(root, "..cache", "f")), true);
  fs.symlinkSync(out, path.join(root, "esc"));
  assert.equal(insideDir(root, path.join(root, "esc", "f")), false);
});

symlinkTest("realFileWithExt resolves symlinks before checking the extension", () => {
  const d = tmp(), key = path.join(d, "key.pem"), ok = path.join(d, "ok.stl");
  fs.writeFileSync(key, "k");
  fs.writeFileSync(ok, "s");
  fs.symlinkSync(key, path.join(d, "innocent.3mf"));
  assert.throws(() => realFileWithExt(path.join(d, "innocent.3mf"), [".3mf", ".stl"]));
  assert.equal(realFileWithExt(ok, [".stl"]), fs.realpathSync(ok));
  assert.throws(() => realFileWithExt(d, [".stl"]));
});

test("resolveOutDir defaults under the work dir", () => {
  const d = tmp();
  process.env.BAMBU_WORK_DIR = d;
  assert.equal(resolveOutDir(undefined, "printables"), path.join(d, "printables"));
  assert.equal(resolveOutDir(path.join(d, "x"), "printables"), path.join(d, "x"));
  assert.equal(workDir(), d);
});

test("resolveOutDir rejects /tmp/x and ~/.ssh", () => {
  process.env.BAMBU_WORK_DIR = tmp();
  for (const p of ["/tmp/x", path.join(os.homedir(), ".ssh")]) assert.throws(() => resolveOutDir(p, "printables"), /out_dir must be under/);
});

test("checkSliceOutDir rejects separators, newlines and the preset dir", () => {
  const presets = tmp();
  for (const p of ["a;b", "a\nb", "a\rb", "a\u0000b", presets, path.join(presets, "sub")]) assert.throws(() => checkSliceOutDir(p, presets), undefined, JSON.stringify(p));
  assert.doesNotThrow(() => checkSliceOutDir(tmp(), presets));
  assert.equal(checkSliceOutDir(path.join(presets, "..", "ok"), presets), path.resolve(presets, "..", "ok"));
});

symlinkTest("checkSliceOutDir uses the resolved path so dotdot cannot reach the preset dir through a symlink", () => {
  const presets = tmp(), t = tmp();
  fs.mkdirSync(path.join(presets, "sub"));
  fs.symlinkSync(path.join(presets, "sub"), path.join(t, "l"));
  // the checked path is the returned (lexically resolved) path, so "<t>/l/.." is used as <t>, never the symlink target's parent
  const used = checkSliceOutDir(path.join(t, "l", ".."), presets);
  assert.equal(used, path.resolve(t));
  assert.equal(insideDir(presets, used), false);
  // and the symlink spelled directly is rejected
  assert.throws(() => checkSliceOutDir(path.join(t, "l"), presets), /preset/);
});

test("makerworldFileName picks a safe .3mf name", async () => {
  const { makerworldFileName: n } = await import("../dist/tools/cloud.js");
  assert.equal(n("Benchy: v2", 7), "makerworld_7.3mf");
  assert.equal(n("", 7), "makerworld_7.3mf");
  assert.equal(n("  ", 7), "makerworld_7.3mf");
  assert.equal(n(undefined, 7), "makerworld_7.3mf");
  assert.equal(n(".3mf", 7), "makerworld_7.3mf");
  assert.equal(n("cube", 7), "cube.3mf");
  assert.equal(n("cube.3mf", 7), "cube.3mf");
  assert.equal(n("a/b", 7), "a_b.3mf");
});

symlinkTest("resolveOutDir rejects a default folder that is a symlink pointing outside", () => {
  const w = tmp(), out = tmp();
  process.env.BAMBU_WORK_DIR = w;
  fs.symlinkSync(out, path.join(w, "printables"));
  assert.throws(() => resolveOutDir(undefined, "printables"), /out_dir must be under/);
  assert.equal(resolveOutDir(undefined, "makerworld"), path.join(w, "makerworld"));
});

test("downloadsDir honours BAMBU_DOWNLOAD_DIR", () => {
  process.env.BAMBU_WORK_DIR = "/w";
  process.env.BAMBU_DOWNLOAD_DIR = "/dl/x";
  try { assert.equal(downloadsDir(), path.resolve("/dl/x")); } finally { delete process.env.BAMBU_DOWNLOAD_DIR; }
  assert.equal(downloadsDir(), path.join("/w", "downloads"));
});

test("lastSegment ignores platform drive-letter rules", () => {
  assert.equal(lastSegment("a:b.stl"), "a:b.stl");
  assert.equal(lastSegment("dir\\x.stl"), "x.stl");
  assert.equal(lastSegment("dir/x.stl"), "x.stl");
  assert.equal(lastSegment("x.stl"), "x.stl");
});
