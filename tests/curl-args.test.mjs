import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { printablesCurlArgs } from "../dist/tools/printables.js";
import { curl, curlArgs, curlConfig } from "../dist/tools/cloud.js";

test("curlArgs never contains header values", () => {
  const a = curlArgs("https://x");
  assert.ok(a.includes("--config") && a.includes("-"));
  assert.ok(!a.includes("-H"));
});

test("curlConfig escapes quotes and backslashes", () => {
  assert.equal(curlConfig({ Authorization: 'Bearer a"b\\c' }), 'header = "Authorization: Bearer a\\"b\\\\c"\n');
});

test("curlConfig rejects CR, LF and NUL", () => {
  for (const bad of ["a\r", "a\nb", "a\0"]) {
    assert.throws(() => curlConfig({ X: bad }));
    assert.throws(() => curlConfig({ [bad]: "v" }));
  }
});

test("curl sends headers read from stdin", { skip: spawnSync("curl", ["--version"]).error ? "no curl" : false }, async () => {
  const srv = createServer((req, res) => res.end(req.headers.authorization || "")).listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  try {
    const r = await curl(`http://127.0.0.1:${srv.address().port}/`, { Authorization: "Bearer t0k" });
    assert.equal(r.status, 200);
    assert.equal(r.body.toString(), "Bearer t0k");
  } finally { srv.close(); }
});

test("printables curl args carry no headers", () => {
  const a = printablesCurlArgs("https://x", '{"q":1}');
  assert.ok(!a.includes("-H") && a.includes("--config") && a.includes("-d"));
});
