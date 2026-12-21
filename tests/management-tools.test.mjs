import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// config.js reads BAMBU_MCP_CONFIG_DIR once, when it is first imported
const dir = mkdtempSync(join(tmpdir(), "mgmt-test-"));
process.env.BAMBU_MCP_CONFIG_DIR = dir;
const file = join(dir, "printers.json");
const { registerManagementTools } = await import("../dist/tools/management.js");

const tools = new Map();
const fleet = { connectPrinter: async () => 'lan', disconnectPrinter: () => {}, getPrinter: () => undefined };
registerManagementTools({ tool: (name, _d, _s, handler) => tools.set(name, handler) }, fleet);
const call = async (name, args = {}) => (await tools.get(name)(args)).content[0].text;
const printer = { id: "p1", name: "P1", host: "192.168.1.50", access_code: "12345678", serial_number: "01P00A000000001" };

test("add_printer refuses a printers.json it can't read and leaves the file alone", async () => {
  const bad = '{"printers":[{"id":"a"},]}';
  writeFileSync(file, bad);
  assert.match(await call("add_printer", printer), /^printers\.json could not be read; nothing was changed/);
  assert.equal(readFileSync(file, "utf-8"), bad);
});

test("a null or non-object entry doesn't break add, remove, reconnect or list", async () => {
  writeFileSync(file, JSON.stringify({ printers: [null, 7] }));
  assert.match(await call("add_printer", printer), /added and connected/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf-8")).printers.map((p) => p?.id ?? p), [null, 7, "p1"]);
  assert.match(await call("list_printers"), /## P1 \(`p1`\)/);
  assert.match(await call("reconnect_printer", { printer: "all" }), /invalid saved entry/);
  assert.match(await call("remove_printer", { id: "nope" }), /not found/);
  assert.match(await call("remove_printer", { id: "p1" }), /removed/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf-8")).printers, [null, 7]);
});
