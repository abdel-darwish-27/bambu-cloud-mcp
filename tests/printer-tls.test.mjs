import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { BambuMQTTClient } from '../dist/mqtt-client.js';
import { withFtpClient } from '../dist/ftp-client.js';
import { printerCaFiles } from '../dist/printer-ca.js';
import { toolPath } from '../dist/child-env.js';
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
  await assert.rejects(mqttClient(server.address().port).connect(), (err) => {
    assert.match(err.message, /\(TLS verification failed; set BAMBU_TLS_INSECURE=1 only if you trust this network\)$/);
    assert.equal(err.cause?.code, 'UNABLE_TO_VERIFY_LEAF_SIGNATURE');
    return true;
  });
});

test('MQTT warns again on each automatic reconnect when verification is off', needsOpenssl, async (t) => {
  const warn = t.mock.method(console, 'error', () => {});
  const server = await tlsServer(certs.wrong);
  t.after(() => server.close());
  process.env.BAMBU_TLS_INSECURE = '1';
  try {
    const client = mqttClient(server.address().port);
    const attempt = client.connect().catch(() => {});
    client.client.emit('reconnect'); // what mqtt.js emits before each reconnect it starts by itself
    await attempt;
  } finally {
    delete process.env.BAMBU_TLS_INSECURE;
  }
  assert.equal(warn.mock.calls.filter((c) => /verification is OFF/.test(c.arguments[0])).length, 2);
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

test('FTPS names the opt-out when the CA is unknown', needsOpenssl, async (t) => {
  const server = await ftpsServer(certs.stranger);
  t.after(() => server.close());
  await assert.rejects(withFtpClient(ftpPrinter(server.address().port), async () => {}), (err) => {
    assert.match(err.message, /\(TLS verification failed; set BAMBU_TLS_INSECURE=1 only if you trust this network\)$/);
    assert.equal(err.cause?.code, 'UNABLE_TO_VERIFY_LEAF_SIGNATURE');
    return true;
  });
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

test('camera fallbacks get the serial, CA and access code through their environment, and a refused certificate is named', { skip: process.platform === 'win32' && 'uses a POSIX shell stand-in for Python' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camera-env-'));
  // no cloud agent (LAN transport), a throw-away HOME, and no inherited CA: the scripts only know what camera_snapshot passes
  const env = { BAMBU_PYTHON: path.join(dir, 'python'), BAMBU_TRANSPORT: 'lan', HOME: dir, BAMBU_PRINTER_CA: undefined };
  const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const apply = (vars) => { for (const [key, value] of Object.entries(vars)) if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  t.after(() => { apply(before); fs.rmSync(dir, { recursive: true, force: true }); });
  apply(env);
  const log = path.join(dir, 'calls.log');
  // answers the Pillow probe, then logs what each script was given and fails, so both fallbacks run;
  // lan_camera.py reports a refused certificate unless verification is off
  fs.writeFileSync(env.BAMBU_PYTHON, `#!/bin/sh
[ "$1" = "-c" ] && exit 0
echo "$(basename "$1") args=$# host=$BAMBU_CAMERA_HOST serial=$BAMBU_CAMERA_EXPECTED_SERIAL code=$BAMBU_ACCESS_CODE ca=$BAMBU_PRINTER_CA ffmpeg=$BAMBU_FFMPEG argv=$*" >> '${log}'
case "$1" in *lan_camera.py) [ "$BAMBU_TLS_INSECURE" = 1 ] || echo "Printer certificate refused: [SSL: CERTIFICATE_VERIFY_FAILED] stand-in" >&2;; esac
echo '{"ok": false, "error": "stand-in"}'
exit 1
`, { mode: 0o755 });
  const tools = new Map();
  const config = { id: 'p', host: '127.0.0.1', accessCode: 'S3cretAC', serialNumber: serial };
  registerCloudTools({ tool: (name, _d, _s, handler) => tools.set(name, handler), registerTool: (name, _c, handler) => tools.set(name, handler) },
    { resolvePrinters: () => [{ config }] }, {});
  const r = await tools.get('camera_snapshot')({ printer: 'p' });
  // the SD fallback still ran, and the reply says why live view failed and how to opt out
  assert.equal(r.content[0].text, "No camera image: stand-in LAN Only Liveview refused the printer's certificate " +
    '([SSL: CERTIFICATE_VERIFY_FAILED] stand-in); BAMBU_TLS_INSECURE=1 skips verification, only on a network you trust.');
  const ca = printerCaFiles().join(path.delimiter);
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  assert.equal(calls.length, 2, calls.join('\n'));
  // both helpers start the same ffmpeg the server would (absolute on Windows)
  const ffmpeg = toolPath('ffmpeg');
  assert.ok(calls[0].startsWith(`lan_camera.py args=2 host=127.0.0.1 serial=${serial} code=S3cretAC ca=${ca} ffmpeg=${ffmpeg} argv=`), calls[0]);
  assert.ok(calls[1].startsWith(`camera_frame.py args=3 host= serial=${serial} code=S3cretAC ca=${ca} ffmpeg=${ffmpeg} argv=`), calls[1]);
  for (const call of calls) assert.doesNotMatch(call.split(' argv=')[1], /S3cretAC/);
  // with verification off, the server itself logs the warning before the SD fallback starts, even if the script succeeds
  const warn = t.mock.method(console, 'error', () => {});
  process.env.BAMBU_TLS_INSECURE = '1';
  try {
    assert.equal((await tools.get('camera_snapshot')({ printer: 'p' })).content[0].text, 'No camera image: stand-in');
  } finally {
    delete process.env.BAMBU_TLS_INSECURE;
  }
  assert.equal(warn.mock.calls.filter((c) => /verification is OFF/.test(c.arguments[0])).length, 1);
});

test('the LAN camera fallback keeps the access code off the command line', () => {
  const cloud = fs.readFileSync(fileURLToPath(new URL('../src/tools/cloud.ts', import.meta.url)), 'utf8');
  assert.equal(cloud.includes('rtsps://bblp:'), false, 'cloud.ts still puts the access code in an rtsps:// URL');
});

test.after(() => {
  if (certs) fs.rmSync(certs.dir, { recursive: true, force: true });
  for (const [key, value] of [['BAMBU_PRINTER_CA', saved.ca], ['BAMBU_TLS_INSECURE', saved.insecure]]) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});
