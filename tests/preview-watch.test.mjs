import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { capturePreview, previewTarget, watchFrames, watchHelper, watchTarget } from '../dist/camera-preview.js';
import { PreviewWatch, servePreview } from '../dist/preview-watch.js';

const printer = { host: '192.168.1.2', accessCode: 'fixture' };
const picture = n => Buffer.concat([Buffer.from([255, 216]), Buffer.alloc(110, n), Buffer.from([255, 217])]);

test('other models need explicit viewer opt-in and never qualify for regular snapshots', async () => {
  assert.ok(watchTarget({ ...printer, serialNumber: '20P000000000000' }));
  for (const prefix of ['00M', '01P', '039', '094', 'ZZZ']) {
    const other = { ...printer, model: 'X2D', serialNumber: prefix + '000000000000' };
    assert.equal(watchTarget(other), false);
    assert.equal(watchTarget(other, true), true);
    assert.equal(previewTarget(other), false);
    assert.equal(await capturePreview(other), null);
    await assert.rejects(watchFrames(other, new AbortController().signal).next(), /Preview unavailable/);
  }
  const other = { ...printer, serialNumber: '00M000000000000' };
  for (const change of [{ serialNumber: '00M' }, { serialNumber: undefined }, { serialNumber: '00M00000000000?' },
    { host: '127.0.0.1' }, { host: '192.0.2.1' }, { host: '10.0.0.1:6000' },
    { accessCode: undefined }, { accessCode: 'bad&key' }]) {
    assert.equal(watchTarget({ ...other, ...change }, true), false);
  }
});

test('experimental watch rejects the wrong printer and mismatched preview certificates', async t => {
  const other = { ...printer, serialNumber: '00M000000000000' };
  const signal = new AbortController().signal;
  const paths = ['BAMBU_PREVIEW_CA', 'BAMBU_PREVIEW_PLUGIN'];
  const saved = paths.map(key => process.env[key]);
  const original = tls.connect;
  t.after(() => {
    tls.connect = original;
    syncBuiltinESMExports();
    paths.forEach((key, i) => {
      if (saved[i] === undefined) delete process.env[key];
      else process.env[key] = saved[i];
    });
  });
  for (const key of paths) process.env[key] = fileURLToPath(import.meta.url);
  const ports = [];
  let serial = '00M000000000001';
  tls.connect = (options, ready) => {
    ports.push(options.port);
    const socket = new EventEmitter();
    socket.getPeerCertificate = () => ({ raw: Buffer.from(String(options.port)) });
    socket.destroy = () => socket.emit('close');
    queueMicrotask(() => {
      if (options.port === 8883) {
        assert.equal(options.rejectUnauthorized, true);
        const error = options.checkServerIdentity(options.host, { subject: { CN: serial } });
        if (error) {
          socket.emit('error', error);
          socket.destroy();
          return;
        }
      }
      ready();
    });
    return socket;
  };
  syncBuiltinESMExports();
  await assert.rejects(watchFrames(other, signal, true).next());
  assert.deepEqual(ports, [8883]);
  serial = other.serialNumber;
  await assert.rejects(watchFrames(other, signal, true).next());
  assert.deepEqual(ports, [8883, 8883, 6000]);
});

// Run Node in place of the native helper, with a deliberately split length and payload.
function fakeHelper(t, reply, timeout = 1000) {
  const dir = mkdtempSync(join(tmpdir(), 'preview-watch-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const script = join(dir, 'producer.mjs');
  writeFileSync(script, `import { createInterface } from 'node:readline';
    let line = 0;
    const emit = n => {
      const b = Buffer.concat([Buffer.from([0, 0, 0, 114, 255, 216]), Buffer.alloc(110, n), Buffer.from([255, 217])]);
      process.stdout.write(b.subarray(0, 2));
      setTimeout(() => process.stdout.write(b.subarray(2)), 5);
    };
    for await (const text of createInterface({ input: process.stdin })) {
      if (text !== (['192.168.1.2','fixture'][line++] ?? 'next')) process.exit(2);
      if (line < 3) continue;
      ${reply}
    }`);
  const abort = new AbortController();
  t.after(() => abort.abort());
  return { iterator: watchHelper(printer, script, dir, abort.signal, process.execPath, timeout), abort };
}

test('the helper returns one framed JPEG per request, then closes on cancel', async t => {
  const { iterator, abort } = fakeHelper(t, 'emit(line)');
  assert.deepEqual((await iterator.next()).value, picture(3));
  assert.deepEqual((await iterator.next()).value, picture(4));
  abort.abort();
  assert.ok((await iterator.next()).done);
});

test('a stuck second read times out and a malformed length never allocates an image', async t => {
  const stuck = fakeHelper(t, 'if (line === 3) emit(1);', 100);
  assert.deepEqual((await stuck.iterator.next()).value, picture(1));
  assert.ok((await stuck.iterator.next()).done);
  const bad = fakeHelper(t, 'process.stdout.write(Buffer.alloc(4, 255));');
  await assert.rejects(bad.iterator.next(), /Invalid preview length/);
});

test('a shared loopback viewer skips old frames and shuts down after the last poll', async t => {
  let opens = 0, closes = 0;
  const watch = new PreviewWatch(async function* () {
    opens++;
    try { for (let n = 1; ; n++) yield picture(n); }
    finally { closes++; }
  }, 2, 1800);
  const serial = 'fixture-' + process.pid;
  const { url, close } = await servePreview(watch, serial);
  t.after(close);
  await assert.rejects(servePreview(watch, serial), { code: 'EADDRINUSE' });
  const { origin, hash, hostname } = new URL(url);
  assert.equal(hostname, '127.0.0.1');
  const read = (after = '', extra) => fetch(origin + '/frame', {
    headers: { Authorization: 'Bearer ' + hash.slice(1), 'X-After': after, ...extra },
  });
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.ok(!(await page.text()).includes(hash.slice(1)));
  assert.equal((await fetch(origin + '/frame')).status, 403);
  assert.equal((await read('', { Authorization: 'Bearer wrong' })).status, 403);
  assert.equal((await read('', { Origin: 'https://example.org' })).status, 403);
  assert.equal(opens, 0);
  await Promise.all([read(), read()]);
  const first = await read(), second = await read();
  assert.equal(first.headers.get('x-sequence'), '1');
  assert.match(first.headers.get('cache-control'), /no-store/);
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), picture(1));
  assert.deepEqual(Buffer.from(await second.arrayBuffer()), picture(1));
  assert.equal((await read('1')).status, 204);
  await sleep(1120);
  const slow = await read('1');
  const newest = Number(slow.headers.get('x-sequence'));
  assert.ok(newest >= 3);
  assert.deepEqual(Buffer.from(await slow.arrayBuffer()), picture(newest));
  assert.equal(opens, 1);
  await sleep(1950);
  assert.equal(closes, 1);
  assert.equal((await read()).status, 204);
  assert.equal(opens, 2);
  await close();
  assert.equal(closes, 2);
});

test('a stalled picture ages through reconnects and recovers on a different JPEG', async t => {
  let opens = 0, changed = false;
  const watch = new PreviewWatch(async function* () {
    opens++;
    yield picture(1);
    if (opens === 1) throw new Error('private details');
    while (true) yield picture(changed ? 2 : 1);
  }, 2, 6000);
  t.after(() => watch.stop());
  assert.equal(watch.poll().state, 'Connecting');
  await sleep(650);
  const old = watch.poll();
  assert.equal(old.state, 'Reconnecting');
  assert.equal(old.rate, 1);
  assert.equal(opens, 1);
  await sleep(2550);
  assert.equal(opens, 2);
  assert.equal(watch.poll().state, 'Stale');
  assert.equal(watch.poll().frame.received, old.frame.received);
  changed = true;
  await sleep(1100);
  assert.equal(watch.poll().state, 'Watching');
  assert.equal(watch.poll().frame.sequence, 2);
});

test('a new watch waits for teardown instead of starting a second worker', async t => {
  let opens = 0, active = 0, peak = 0;
  const watch = new PreviewWatch(async function* () {
    opens++;
    peak = Math.max(peak, ++active);
    try { yield picture(1); }
    finally { await sleep(50); active--; }
  });
  t.after(() => watch.stop());
  watch.poll();
  await sleep(20);
  const stopping = watch.stop();
  assert.equal(watch.poll().frame, undefined);
  await stopping;
  assert.equal(opens, 2);
  assert.equal(peak, 1);
});

test('idle link expires and a new session rejects the old private link', async t => {
  const serial = 'idle-' + process.pid;
  const watch = new PreviewWatch(async function* () { yield picture(2); });
  const first = await servePreview(watch, serial, 50);
  t.after(first.close);
  await sleep(150);
  const second = await servePreview(watch, serial);
  t.after(second.close);
  const { origin, hash } = new URL(first.url);
  assert.notEqual(first.url, second.url);
  assert.equal((await fetch(origin + '/frame', { headers: { Authorization: 'Bearer ' + hash.slice(1) } })).status, 403);
});

test('three slow reads lower the target to 1 fps, an idle restart resets it', async t => {
  const watch = new PreviewWatch(async function* (signal) {
    yield picture(1);
    for (let n = 2; ; n++) {
      await sleep(530, undefined, { signal });
      yield picture(n);
    }
  });
  t.after(() => watch.stop());
  const deadline = Date.now() + 5000;
  while (watch.poll().rate === 2 && Date.now() < deadline) await sleep(50);
  assert.equal(watch.poll().rate, 1);
  await watch.stop();
  assert.equal(watch.poll().rate, 2);
});
