import { test } from "node:test";
import assert from "node:assert/strict";
import { printerEntryProblem } from "../dist/printer-entry.js";

const ok = { accessCode: "12345678", serialNumber: "01P00A123456789" };
const p = (host, extra = {}) => printerEntryProblem({ ...ok, host, ...extra }, extra.env ?? {});

test("accepts private, CGNAT, link-local, ULA and .local hosts", () => {
  for (const h of ["192.168.1.10", "10.0.0.5", "172.31.255.1", "100.100.1.1", "169.254.3.4", "fd12::1", "[fe80::1]", "x2d.local", "printer.home.arpa", "bambu.lan", "::ffff:192.168.1.5"])
    assert.equal(p(h), null, h);
});

test("rejects public, loopback and odd hosts", () => {
  for (const h of ["8.8.8.8", "127.0.0.1", "example.com", "1.2.3.4.nip.io", "::ffff:8.8.8.8", "192.168.1.1.evil.com", "http://192.168.1.2", "\\\\server\\share", "", "172.32.0.1", "100.128.0.1"])
    assert.notEqual(p(h), null, h);
});

test("opt-out env allows any host", () => {
  assert.equal(printerEntryProblem({ ...ok, host: "example.com" }, { BAMBU_ALLOW_ANY_PRINTER_HOST: "1" }), null);
});

test("rejects bad access codes and serials", () => {
  for (const accessCode of ["ab\0cd", "ab cd", "ab=cd", "a".repeat(65), ""])
    assert.notEqual(printerEntryProblem({ ...ok, host: "192.168.1.2", accessCode }, {}), null);
  for (const serialNumber of ["1234567", 'abcdefg"h', "a".repeat(33)])
    assert.notEqual(printerEntryProblem({ ...ok, host: "192.168.1.2", serialNumber }, {}), null);
});
