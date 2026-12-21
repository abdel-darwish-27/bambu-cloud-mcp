import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { printerCaCandidates, printerCaFiles, printerCaPath, printerTlsOptions, tlsFailureHint } from '../dist/printer-ca.js';
import { haveOpenssl, makePrinterCerts, serial, tlsServer } from './fixtures/printer-certs.mjs';

const bundled = fileURLToPath(new URL('../certs/bambu-printer-ca.pem', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'printer-ca-'));
const certs = haveOpenssl ? makePrinterCerts() : null;
const needsOpenssl = { skip: !haveOpenssl && 'needs openssl on PATH' };

// Connect to a local server holding `identity` with the options the printer connections use.
async function handshake(identity, options) {
  const server = await tlsServer(identity);
  try {
    await new Promise((resolve, reject) => {
      const socket = tls.connect({ port: server.address().port, host: '127.0.0.1', ...options }, () => { socket.end(); resolve(); });
      socket.once('error', reject);
    });
  } finally {
    server.close();
  }
}

test('candidates order', () => {
  const home = path.join(tmp, 'home');
  for (const d of ['100-1000', '100-3000', '100-2000.tmp-abc']) fs.mkdirSync(path.join(home, '.bambu-mcp', 'studio-res', d), { recursive: true });
  const list = printerCaCandidates({ BAMBU_PRINTER_CA: '/x/ca.pem', BAMBU_STUDIO_RESOURCES: '/res' }, 'linux', home);
  assert.equal(list[0], '/x/ca.pem');
  assert.equal(list[1], '/res/cert/printer.cer');
  assert.equal(list.at(-1), bundled);
  // the AppImage cache newest first, half-finished extractions skipped; then the system and user Flatpaks
  const cache = (d) => path.posix.join(home, '.bambu-mcp', 'studio-res', d, 'squashfs-root/resources/cert/printer.cer');
  assert.deepEqual(list.slice(2, -1), [cache('100-3000'), cache('100-1000'),
    '/var/lib/flatpak/app/com.bambulab.BambuStudio/current/active/files/share/BambuStudio/cert/printer.cer',
    path.posix.join(home, '.local/share/flatpak/app/com.bambulab.BambuStudio/current/active/files/share/BambuStudio/cert/printer.cer')]);
  assert.deepEqual(printerCaCandidates({}, 'darwin', '/Users/me'), [
    '/Applications/BambuStudio.app/Contents/Resources/cert/printer.cer',
    '/Users/me/Applications/BambuStudio.app/Contents/Resources/cert/printer.cer', bundled]);
  assert.deepEqual(printerCaCandidates({ ProgramFiles: 'C:\\PF', PATH: '' }, 'win32', 'C:\\Users\\me'),
    ['C:\\PF\\Bambu Studio\\resources\\cert\\printer.cer', bundled]);
});

test('bundled CA is used when nothing else exists', (t) => {
  const warn = t.mock.method(console, 'error', () => {});
  const empty = fs.mkdtempSync(path.join(tmp, 'empty-'));
  const notCert = path.join(empty, 'not-a-cert.pem');
  fs.writeFileSync(notCert, 'not a certificate');
  assert.equal(printerCaPath({ BAMBU_PRINTER_CA: notCert, BAMBU_STUDIO_RESOURCES: empty }, 'freebsd', empty), bundled);
  // an unusable override is named on stderr, then the search goes on
  assert.equal(warn.mock.callCount(), 1);
  assert.ok(warn.mock.calls[0].arguments[0].includes(`BAMBU_PRINTER_CA=${notCert} is missing or holds no certificate`), warn.mock.calls[0].arguments[0]);
  assert.equal(printerCaPath({ BAMBU_PRINTER_CA: path.join(empty, 'missing.pem') }, 'freebsd', empty), bundled);
  assert.equal(warn.mock.callCount(), 2);
  if (certs) assert.equal(printerCaPath({ BAMBU_PRINTER_CA: certs.ca }, 'freebsd', empty), certs.ca);
  assert.equal(warn.mock.callCount(), 2);
});

test('the bundled CA is trusted alongside the CA file found first', needsOpenssl, async () => {
  const empty = fs.mkdtempSync(path.join(tmp, 'empty-'));
  assert.deepEqual(printerCaFiles({}, 'freebsd', empty), [bundled]);
  assert.deepEqual(printerCaFiles({ BAMBU_PRINTER_CA: certs.ca }, 'freebsd', empty), [certs.ca, bundled]);
  // an older "Studio" file holds only CA A; a printer whose leaf comes from CA B, only in the bundled file, still verifies
  const options = printerTlsOptions(serial, { BAMBU_PRINTER_CA: certs.ca }, certs.otherCa);
  await handshake(certs.stranger, options);
  await handshake(certs.good, options);
});

test('CA paths are absolute, so helpers started elsewhere still find them', needsOpenssl, (t) => {
  const empty = fs.mkdtempSync(path.join(tmp, 'empty-'));
  // a copy under the working folder: on Windows os.tmpdir() can be on another drive, where no relative path exists
  const local = fs.mkdtempSync(path.join(process.cwd(), '.printer-ca-test-'));
  t.after(() => fs.rmSync(local, { recursive: true, force: true }));
  const ca = path.join(local, 'ca.pem');
  fs.copyFileSync(certs.ca, ca);
  const relative = path.relative(process.cwd(), ca);
  assert.ok(!path.isAbsolute(relative));
  assert.equal(printerCaPath({ BAMBU_PRINTER_CA: relative }, 'freebsd', empty), ca);
  assert.deepEqual(printerCaFiles({ BAMBU_PRINTER_CA: relative }, 'freebsd', empty), [ca, bundled]);
});

test('bundled file holds the BBL CAs', () => {
  const pems = fs.readFileSync(bundled, 'utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  assert.equal(pems.length, 5);
  const names = new Set(pems.map((pem) => new crypto.X509Certificate(pem).subject.match(/^CN=(.*)$/m)[1]));
  assert.deepEqual([...names].sort(), ['BBL CA', 'BBL CA2 ECC', 'BBL CA2 RSA']);
});

test('printerTlsOptions verifies a matching serial', needsOpenssl, async () => {
  const options = printerTlsOptions(serial, { BAMBU_PRINTER_CA: certs.ca });
  assert.equal(options.rejectUnauthorized, true);
  await handshake(certs.good, options);
});

test('wrong CN is refused', needsOpenssl, async () => {
  await assert.rejects(handshake(certs.wrong, printerTlsOptions(serial, { BAMBU_PRINTER_CA: certs.ca })),
    /Printer certificate is for "01P00A000000002", expected serial 01P00A000000001\. .*BAMBU_TLS_INSECURE=1/);
});

test('unknown CA is refused', needsOpenssl, async () => {
  const err = await handshake(certs.stranger, printerTlsOptions(serial, { BAMBU_PRINTER_CA: certs.ca })).then(() => null, (e) => e);
  assert.ok(err, 'a certificate from another CA was accepted');
  assert.match(err.code, /^(UNABLE_TO|SELF_SIGNED|CERT_|DEPTH_ZERO)/);
  assert.match(tlsFailureHint(err), / \(TLS verification failed; set BAMBU_TLS_INSECURE=1 only if you trust this network\)$/);
  assert.equal(tlsFailureHint(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })), 'connect ECONNREFUSED');
});

test('empty serial throws', () => {
  for (const missing of ['', undefined]) {
    assert.throws(() => printerTlsOptions(missing, { BAMBU_PRINTER_CA: bundled }),
      { message: "Printer serial number is required to verify the printer's certificate. Set it with add_printer, or set BAMBU_TLS_INSECURE=1 to skip verification." });
  }
});

test('insecure mode warns on every call', (t) => {
  const warn = t.mock.method(console, 'error', () => {});
  assert.deepEqual(printerTlsOptions(serial, { BAMBU_TLS_INSECURE: '1' }), { rejectUnauthorized: false });
  assert.deepEqual(printerTlsOptions('', { BAMBU_TLS_INSECURE: '1' }), { rejectUnauthorized: false });
  assert.equal(warn.mock.callCount(), 2);
  for (const call of warn.mock.calls) {
    assert.equal(call.arguments[0], 'WARNING: printer TLS verification is OFF (BAMBU_TLS_INSECURE=1); the access code can be intercepted on this network.');
  }
});

test.after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  if (certs) fs.rmSync(certs.dir, { recursive: true, force: true });
});
