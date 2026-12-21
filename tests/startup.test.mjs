import test from 'node:test';
import assert from 'node:assert/strict';
import { awaitStartup, waitForStartupBeforeTools } from '../dist/startup.js';

test('a tool call waits for pending startup only while no printer is connected', async () => {
  let release, size = 0, pending = new Promise(r => { release = r; });
  const ready = awaitStartup(() => size, () => pending, 5000);
  let done = false;
  const waiting = ready().then(() => { done = true; });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(done, false);
  release();
  await waiting;
  assert.equal(done, true);
  size = 1; pending = new Promise(() => {});
  await ready(); // a connected printer: no wait even though startup is still pending
  size = 0; pending = null;
  await ready(); // startup finished: no wait
});

test('the startup wait is capped', async () => {
  const t0 = Date.now();
  await awaitStartup(() => 0, () => new Promise(() => {}), 50)();
  assert.ok(Date.now() - t0 < 1000);
});

test('tool handlers registered after wrapping run ready() first', async () => {
  const order = [];
  const server = { handlers: [], tool(...a) { this.handlers.push(a.at(-1)); }, registerTool(...a) { this.handlers.push(a.at(-1)); } };
  waitForStartupBeforeTools(server, async () => { order.push('ready'); });
  server.tool('x', {}, async () => { order.push('x'); return 1; });
  server.registerTool('y', {}, async () => { order.push('y'); return 2; });
  assert.equal(await server.handlers[0](), 1);
  assert.equal(await server.handlers[1](), 2);
  assert.deepEqual(order, ['ready', 'x', 'ready', 'y']);
});
