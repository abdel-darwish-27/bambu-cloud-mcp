import { test } from "node:test";
import assert from "node:assert/strict";
import { printerEntryProblem, normalizePrinterHost, hostResolvesLocal, addPrinterProblem, validPrinters, reconnectProblem, connectProblem } from "../dist/printer-entry.js";

const ok = { accessCode: "12345678", serialNumber: "01P00A123456789" };
const p = (host, extra = {}) => printerEntryProblem({ id: "a", ...ok, host, ...extra }, extra.env ?? {});

test("accepts private, CGNAT, link-local, ULA and .local hosts", () => {
  for (const h of ["192.168.1.10", "10.0.0.5", "172.31.255.1", "100.100.1.1", "169.254.3.4", "fd12::1", "[fe80::1]", "x2d.local", "printer.home.arpa", "bambu.lan", "::ffff:192.168.1.5"])
    assert.equal(p(h), null, h);
});

test("rejects public, loopback and odd hosts", () => {
  for (const h of ["8.8.8.8", "127.0.0.1", "example.com", "1.2.3.4.nip.io", "::ffff:8.8.8.8", "192.168.1.1.evil.com", "http://192.168.1.2", "\\\\server\\share", "", "172.32.0.1", "100.128.0.1"])
    assert.notEqual(p(h), null, h);
});

test("opt-out env allows any host", () => {
  assert.equal(printerEntryProblem({ id: "a", ...ok, host: "example.com" }, { BAMBU_ALLOW_ANY_PRINTER_HOST: "1" }), null);
});

test("rejects bad access codes and serials", () => {
  for (const accessCode of ["ab\0cd", "ab cd", "ab=cd", "a".repeat(65), ""])
    assert.notEqual(printerEntryProblem({ id: "a", ...ok, host: "192.168.1.2", accessCode }, {}), null);
  for (const serialNumber of ["1234567", 'abcdefg"h', "a".repeat(33)])
    assert.notEqual(printerEntryProblem({ id: "a", ...ok, host: "192.168.1.2", serialNumber }, {}), null);
});

test("whitespace-padded hosts are rejected", () => {
  for (const h of [" 192.168.1.5", "192.168.1.5\n", "x.local "]) assert.notEqual(p(h), null, JSON.stringify(h));
});

test("brackets only around IPv6, and are stripped for storage", () => {
  assert.equal(normalizePrinterHost("[fd12::1]"), "fd12::1");
  assert.equal(normalizePrinterHost("[192.168.1.5]"), "[192.168.1.5]");
  assert.notEqual(p("[192.168.1.5]"), null);
  assert.notEqual(p("[x.local]"), null);
  assert.equal(p("[fd12::1]"), null);
});

const fake = (...addrs) => async () => addrs.map((address) => ({ address }));
test("hostResolvesLocal checks every resolved address", async () => {
  assert.equal(await hostResolvesLocal("x.local", fake("192.168.1.9")), null);
  assert.match(await hostResolvesLocal("x.local", fake("192.168.1.9", "8.8.8.8")), /resolves to 8\.8\.8\.8/);
  assert.equal(await hostResolvesLocal("off.local", async () => { throw new Error("ENOTFOUND"); }), null);
  assert.equal(await hostResolvesLocal("off.local", fake()), null);
  assert.equal(await hostResolvesLocal("192.168.1.5", async () => { throw new Error("no lookup"); }), null);
});

const args = { id: "a", host: "x.local", ...ok };
test("duplicate id is refused unless replace: true", async () => {
  const l = fake("192.168.1.9");
  assert.match(await addPrinterProblem(args, ["a"], {}, l), /already exists\. Pass replace: true/);
  assert.equal(await addPrinterProblem({ ...args, replace: true }, ["a"], {}, l), null);
  assert.equal(await addPrinterProblem(args, ["b"], {}, l), null);
});

test("addPrinterProblem refuses a name resolving to a public address", async () => {
  assert.match(await addPrinterProblem(args, [], {}, fake("8.8.8.8")), /not a local address/);
  assert.equal(await addPrinterProblem(args, [], { BAMBU_ALLOW_ANY_PRINTER_HOST: "1" }, fake("8.8.8.8")), null);
});

test("startup skips invalid saved entries without changing them", () => {
  const saved = [{ id: "good", host: "192.168.1.2", ...ok }, { id: "bad", host: "8.8.8.8", ...ok }];
  const before = JSON.stringify(saved);
  const logs = [];
  assert.deepEqual(validPrinters(saved, (m) => logs.push(m)).map((x) => x.id), ["good"]);
  assert.match(logs[0], /^Skipping printer bad: /);
  assert.equal(JSON.stringify(saved), before);
});

test("malformed saved entries are skipped with a reason, good ones kept", () => {
  const good = { id: "good", host: "192.168.1.2", ...ok };
  const saved = [
    { id: "nohost", ...ok },
    { id: "num", host: "192.168.1.3", accessCode: 12345678, serialNumber: ok.serialNumber },
    { id: "noserial", host: "192.168.1.4", accessCode: "12345678" },
    good,
  ];
  const logs = [];
  assert.deepEqual(validPrinters(saved, (m) => logs.push(m)), [good]);
  assert.equal(logs.length, 3);
  assert.match(logs[0], /missing or invalid host/);
  assert.match(logs[1], /missing or invalid accessCode/);
  assert.match(logs[2], /missing or invalid serialNumber/);
});

test("reconnectProblem refuses invalid saved entries", () => {
  assert.match(reconnectProblem({ id: "z", host: "8.8.8.8", ...ok }), /^Printer z has an invalid saved entry: /);
  assert.equal(reconnectProblem({ id: "z", host: "192.168.1.2", ...ok }), null);
});

test("strict connect check: local ok, public or unresolvable refused, opt-out and IP skip", async () => {
  assert.equal(await connectProblem("x.local", {}, fake("192.168.1.9")), null);
  assert.match(await connectProblem("x.local", {}, fake("8.8.8.8")), /x\.local resolves to 8\.8\.8\.8, which is not a local address/);
  assert.match(await connectProblem("x.local", {}, async () => { throw new Error("ENOTFOUND"); }), /could not resolve x\.local/);
  assert.match(await connectProblem("x.local", {}, fake()), /could not resolve x\.local/);
  assert.equal(await connectProblem("x.local", { BAMBU_ALLOW_ANY_PRINTER_HOST: "1" }, fake("8.8.8.8")), null);
  assert.equal(await connectProblem("192.168.1.5", {}, async () => { throw new Error("no lookup"); }), null);
});

test("non-strict save path still allows a throwing lookup", async () => {
  assert.equal(await addPrinterProblem(args, [], {}, async () => { throw new Error("ENOTFOUND"); }), null);
});

test("validPrinters tolerates a null element", () => {
  const good = { id: "good", host: "192.168.1.2", ...ok };
  const logs = [];
  assert.deepEqual(validPrinters([null, good], (m) => logs.push(m)), [good]);
  assert.equal(logs.length, 1);
});
