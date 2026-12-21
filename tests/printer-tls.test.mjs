import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { BambuMQTTClient } from '../dist/mqtt-client.js';
import { withFtpClient } from '../dist/ftp-client.js';
import { printerCaPath } from '../dist/printer-ca.js';
import { registerCloudTools } from '../dist/tools/cloud.js';
import { haveOpenssl, makePrinterCerts, serial, tlsServer } from './fixtures/printer-certs.mjs';

const certs = haveOpenssl ? makePrinterCerts() : null;
const needsOpenssl = { skip: !haveOpenssl && 'needs openssl on PATH' };
const saved = { ca: process.env.BAMBU_PRINTER_CA, insecure: process.env.BAMBU_TLS_INSECURE };
if (certs) process.env.BAMBU_PRINTER_CA = certs.ca;
delete process.env.BAMBU_TLS_INSECURE;

const mqttClient = (port, deviceId = serial) =>
  new BambuMQTTClient({ host: '127.0.0.1', port, username: 'bblp', password: 'code', deviceId });
const ftpPrinter = (port, serialNumber = serial) => ({ host: '127.0.0.1', port, accessCode: 'code', serialNumber });

// Just enough implicit FTPS to log in: a welcome, 331 for USER, 230 for PASS, 200 for the rest.
async function ftpsServer(identity) {
  const server = tls.createServer(identity, (socket) => {
    socket.write('220 ready\r\n');
    socket.on('data', (data) => {
      for (const line of data.toString().split('\r\n').filter(Boolean)) {
        socket.write(line.startsWith('USER') ? '331 password\r\n' : line.startsWith('PASS') ? '230 logged in\r\n' : '200 ok\r\n');
      }
    });
    socket.on('error', () => {});
  });
  server.on('tlsClientError', () => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

test("MQTT connect refuses a server whose certificate CN isn't the serial", needsOpenssl, async (t) => {
  t.mock.method(console, 'error', () => {});
  const server = await tlsServer(certs.wrong);
  t.after(() => server.close());
  await assert.rejects(mqttClient(server.address().port).connect(), /expected serial 01P00A000000001/);
});

test('MQTT names the opt-out when the CA is unknown', needsOpenssl, async (t) => {
  t.mock.method(console, 'error', () => {});
  const server = await tlsServer(certs.stranger);
  t.after(() => server.close());
  await assert.rejects(mqttClient(server.address().port).connect(), /\(TLS verification failed; set BAMBU_TLS_INSECURE=1 only if you trust this network\)$/);
});

test('MQTT completes TLS with the right serial', needsOpenssl, async (t) => {
  t.mock.method(console, 'error', () => {});
  const server = await tlsServer(certs.good);
  t.after(() => server.close());
  let secured = false;
  server.on('secureConnection', () => { secured = true; });
  // the test server hangs up after the handshake, so the MQTT session itself never starts
  const err = await mqttClient(server.address().port).connect().then(() => null, (e) => e);
  assert.equal(secured, true);
  assert.doesNotMatch(String(err?.message), /expected serial|TLS verification failed/);
});

test('FTPS refuses a wrong-CN server', needsOpenssl, async (t) => {
  const server = await ftpsServer(certs.wrong);
  t.after(() => server.close());
  let loggedIn = false;
  await assert.rejects(withFtpClient(ftpPrinter(server.address().port), async () => { loggedIn = true; }), /expected serial 01P00A000000001/);
  assert.equal(loggedIn, false);
});

test('FTPS logs in to the right printer', needsOpenssl, async (t) => {
  const server = await ftpsServer(certs.good);
  t.after(() => server.close());
  assert.equal(await withFtpClient(ftpPrinter(server.address().port), async () => 'in'), 'in');
});

test('a printer without a serial is refused before anything is sent', needsOpenssl, async (t) => {
  const server = await ftpsServer(certs.good);
  t.after(() => server.close());
  let connections = 0;
  server.on('connection', () => connections++);
  const port = server.address().port;
  await assert.rejects(mqttClient(port, '').connect(), /serial number is required/);
  await assert.rejects(withFtpClient(ftpPrinter(port, ''), async () => {}), /serial number is required/);
  assert.equal(connections, 0);
});

test('BAMBU_TLS_INSECURE=1 connects anyway and warns on every connect', needsOpenssl, async (t) => {
  const warn = t.mock.method(console, 'error', () => {});
  const server = await ftpsServer(certs.wrong);
  t.after(() => server.close());
  process.env.BAMBU_TLS_INSECURE = '1';
  try {
    for (let i = 0; i < 2; i++) assert.equal(await withFtpClient(ftpPrinter(server.address().port), async () => 'in'), 'in');
  } finally {
    delete process.env.BAMBU_TLS_INSECURE;
  }
  assert.equal(warn.mock.calls.filter((c) => /verification is OFF/.test(c.arguments[0])).length, 2);
});

test('source scan', () => {
  const hits = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (file.endsWith('.ts')) {
        fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
          if (line.includes('rejectUnauthorized: false')) hits.push(`${path.basename(file)}:${i + 1}`);
        });
      }
    }
  };
  walk(fileURLToPath(new URL('../src', import.meta.url)));
  assert.deepEqual(hits.filter((h) => !h.startsWith('printer-ca.ts:')), []);
  assert.equal(hits.length, 1, hits.join(', '));
});

test('camera_snapshot passes camera_frame.py the serial and the printer CA', { skip: process.platform === 'win32' && 'uses a POSIX shell stand-in for Python' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camera-frame-env-'));
  const savedPython = process.env.BAMBU_PYTHON, savedCa = process.env.BAMBU_PRINTER_CA;
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (savedPython === undefined) delete process.env.BAMBU_PYTHON; else process.env.BAMBU_PYTHON = savedPython;
    if (savedCa !== undefined) process.env.BAMBU_PRINTER_CA = savedCa;
  });
  delete process.env.BAMBU_PRINTER_CA; // so the child only has the CA path if camera_snapshot passes it
  // answers the Pillow probe, then reports what camera_frame.py would have been given
  const python = path.join(dir, 'python');
  fs.writeFileSync(python, '#!/bin/sh\n[ "$1" = "-c" ] && exit 0\nprintf \'{"ok": false, "error": "%s %s"}\\n\' "$BAMBU_CAMERA_EXPECTED_SERIAL" "$BAMBU_PRINTER_CA"\n', { mode: 0o755 });
  process.env.BAMBU_PYTHON = python;
  const tools = new Map();
  const config = { id: 'p', host: '192.168.1.7', accessCode: 'code', serialNumber: serial };
  registerCloudTools({ tool: (name, _d, _s, handler) => tools.set(name, handler), registerTool: (name, _c, handler) => tools.set(name, handler) },
    { resolvePrinters: () => [{ config }] }, {}, async () => null);
  const r = await tools.get('camera_snapshot')({ printer: 'p' });
  assert.equal(r.content[0].text, `No camera image: ${serial} ${printerCaPath()}`);
});

test.after(() => {
  if (certs) fs.rmSync(certs.dir, { recursive: true, force: true });
  for (const [key, value] of [['BAMBU_PRINTER_CA', saved.ca], ['BAMBU_TLS_INSECURE', saved.insecure]]) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});
