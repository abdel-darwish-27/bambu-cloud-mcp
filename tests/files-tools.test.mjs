import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { downloadTarget, legacyFileName, registerFileTools } from "../dist/tools/files.js";
import { downloadWith } from "../dist/ftp-client.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ft-"));

test("downloadTarget uses the remote base name inside the downloads dir", () => {
  const d = tmp();
  process.env.BAMBU_WORK_DIR = d;
  assert.equal(downloadTarget("/cache/model.3mf"), path.join(d, "downloads", "model.3mf"));
  assert.equal(downloadTarget("/cache/model.3mf", "x.3mf"), path.join(d, "downloads", "x.3mf"));
});

test("downloadTarget rejects unsafe names", () => {
  assert.throws(() => downloadTarget("/x.3mf", "../../.bashrc"), /Unsafe file name/);
  assert.throws(() => downloadTarget("/x.3mf", "/etc/passwd"), /Unsafe file name/);
});

test("downloadWith keeps an existing file when the transfer fails", async () => {
  const dest = path.join(tmp(), "m.3mf");
  fs.writeFileSync(dest, "old");
  const client = { downloadTo: async (l) => { fs.writeFileSync(l, "partial"); throw new Error("550 nope"); } };
  await assert.rejects(downloadWith(client, "/m.3mf", dest, { replace: true }), /550/);
  assert.equal(fs.readFileSync(dest, "utf8"), "old");
  assert.deepEqual(fs.readdirSync(path.dirname(dest)), ["m.3mf"]);
});

test("downloadWith writes the file on success", async () => {
  const dest = path.join(tmp(), "m.3mf");
  const client = { downloadTo: async (l) => fs.writeFileSync(l, "data") };
  assert.equal(await downloadWith(client, "/m.3mf", dest), dest);
  assert.equal(fs.readFileSync(dest, "utf8"), "data");
});

test("download_file with a legacy local_path that is a path explains the downloads folder and touches nothing", async (t) => {
  const d = tmp();
  process.env.BAMBU_WORK_DIR = d;
  let used = 0;
  const fleet = new Proxy({}, { get: () => () => { used++; throw new Error("fleet must not be used"); } });
  const server = new McpServer({ name: "t", version: "0" });
  registerFileTools(server, fleet);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(async () => { await client.close(); await server.close(); });
  const r = await client.callTool({ name: "download_file", arguments: { remote_path: "/m.3mf", local_path: "/tmp/x.3mf" } });
  assert.match(r.content[0].text, /plain file name/);
  assert.ok(r.content[0].text.includes(path.join(d, "downloads")));
  assert.equal(used, 0);
  assert.equal(fs.existsSync("/tmp/x.3mf"), false);
});

test("legacy local_path: a bare name acts as file_name, file_name wins, a path is refused", () => {
  const d = tmp();
  process.env.BAMBU_WORK_DIR = d;
  assert.equal(downloadTarget("/cache/m.3mf", legacyFileName(undefined, "model.3mf")), path.join(d, "downloads", "model.3mf"));
  assert.equal(legacyFileName("a.3mf", "b.3mf"), "a.3mf");
  assert.equal(legacyFileName(undefined, undefined), undefined);
  for (const p of ["/tmp/x.3mf", "a/b.3mf", "..", "C:x.3mf"]) assert.throws(() => legacyFileName(undefined, p), /Unsafe file name/);
});

test("download_file accepts a bare local_path and goes on to the printer", async (t) => {
  process.env.BAMBU_WORK_DIR = tmp();
  const fleet = { resolvePrinters: () => { throw new Error("SENTINEL printer lookup"); } };
  const server = new McpServer({ name: "t", version: "0" });
  registerFileTools(server, fleet);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(async () => { await client.close(); await server.close(); });
  const r = await client.callTool({ name: "download_file", arguments: { remote_path: "/m.3mf", local_path: "model.3mf" } });
  assert.match(r.content[0].text, /SENTINEL/);
});
