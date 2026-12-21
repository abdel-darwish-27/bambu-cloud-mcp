import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let n = 0;
async function fresh() {
  const dir = join(mkdtempSync(join(tmpdir(), "cfg-test-")), "conf");
  process.env.BAMBU_MCP_CONFIG_DIR = dir;
  const mod = await import(`../dist/config.js?${n++}`);
  return { dir, file: join(dir, "printers.json"), ...mod };
}
const posix = process.platform === "win32" ? { skip: "POSIX modes" } : {};

test("saveConfig creates a 0700 dir and a 0600 file", posix, async () => {
  const { dir, file, saveConfig } = await fresh();
  saveConfig({ printers: [] });
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("saveConfig tightens an existing 0644 file", posix, async () => {
  const { dir, file, saveConfig } = await fresh();
  saveConfig({ printers: [] });
  chmodSync(file, 0o644);
  chmodSync(dir, 0o755);
  saveConfig({ printers: [] });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test("loadConfig returns empty for a missing file", async () => {
  const { loadConfig } = await fresh();
  assert.deepEqual(loadConfig(), { printers: [] });
});

test("loadConfig throws ConfigReadError for bad JSON", async () => {
  const { dir, file, loadConfig, saveConfig, ConfigReadError } = await fresh();
  saveConfig({ printers: [] });
  writeFileSync(file, "{nope");
  assert.throws(() => loadConfig(), ConfigReadError);
  writeFileSync(file, '{"x":1}');
  assert.throws(() => loadConfig(), ConfigReadError);
});

test("addPrinterToConfig does not overwrite an unreadable file", async () => {
  const { file, saveConfig, addPrinterToConfig, removePrinterFromConfig, ConfigReadError } = await fresh();
  saveConfig({ printers: [] });
  const bad = '{"printers":[{"id":"a"},]}';
  writeFileSync(file, bad);
  assert.throws(() => addPrinterToConfig({ id: "b" }), ConfigReadError);
  assert.throws(() => removePrinterFromConfig("a"), ConfigReadError);
  assert.equal(readFileSync(file, "utf-8"), bad);
});

test("no tmp file is left after save", async () => {
  const { dir, saveConfig } = await fresh();
  saveConfig({ printers: [{ id: "a" }] });
  assert.deepEqual(readdirSync(dir), ["printers.json"]);
});

test("read errors never echo file contents", async () => {
  const { file, saveConfig, loadConfig } = await fresh();
  const { configError } = await import("../dist/tools/management.js");
  saveConfig({ printers: [] });
  writeFileSync(file, '{"printers":[{"id":"a","accessCode":"SECRET12345"},]}');
  let err;
  try { loadConfig(); } catch (e) { err = e; }
  assert.ok(err);
  const shown = [err.message, configError(err).content[0].text].join("\n");
  assert.ok(!shown.includes("SECRET12345") && !shown.includes('"id"'), shown);
  assert.match(err.message, /is not valid JSON/);
});

test("temp file is random, opened exclusively, and gone after save", async () => {
  const realFs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const { dir, saveConfig } = await fresh();
  const seen = [];
  const orig = realFs.openSync;
  realFs.openSync = (p, flags, mode) => { seen.push({ p, flags, mode }); return orig(p, flags, mode); };
  syncBuiltinESMExports();
  try { saveConfig({ printers: [] }); saveConfig({ printers: [] }); } finally { realFs.openSync = orig; syncBuiltinESMExports(); }
  assert.equal(seen.length, 2);
  for (const s of seen) { assert.equal(s.flags, "wx"); assert.equal(s.mode, 0o600); assert.match(s.p, /printers\.json\.tmp-\d+-[0-9a-f]{12}$/); }
  assert.notEqual(seen[0].p, seen[1].p);
  assert.deepEqual(readdirSync(dir), ["printers.json"]);
});

test("a chmod failure makes saveConfig throw on POSIX", posix, async () => {
  const realFs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const { saveConfig } = await fresh();
  const orig = realFs.chmodSync;
  realFs.chmodSync = () => { throw Object.assign(new Error("nope"), { code: "EPERM" }); };
  syncBuiltinESMExports();
  try { assert.throws(() => saveConfig({ printers: [] }), /nope/); } finally { realFs.chmodSync = orig; syncBuiltinESMExports(); }
});
