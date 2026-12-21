import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { BambuMQTTClient, lanReachable } from '../dist/mqtt-client.js';

const config = { host: '10.0.0.4', port: 8883, username: 'bblp', password: 'code', deviceId: 'SERIAL' };

function fakeAgent(reply) {
  const calls = [];
  return {
    calls,
    async call(cmd, args) { calls.push([cmd, args]); return reply; },
  };
}

test('without a LAN connection, status comes from the cloud agent', async () => {
  const client = new BambuMQTTClient(config);
  client.viaCloud = true;
  const agent = fakeAgent({ ok: true, message: { print: { gcode_state: 'RUNNING', mc_percent: 58, sdcard: false, ams: { ams: [] } } } });
  client.statusAgent = () => agent;
  const s = await client.requestStatus();
  assert.equal(s.gcode_state, 'RUNNING');
  assert.equal(s.mc_percent, 58);
  // no access code: changing it restarts the agent shared with other printers' prints
  assert.deepEqual(agent.calls, [['status', { dev: 'SERIAL' }]]);
});

test('no cloud report and no LAN connection fails, saying why', async () => {
  const client = new BambuMQTTClient(config);
  client.viaCloud = true;
  client.statusAgent = () => fakeAgent({ ok: false, error: 'no status from printer over cloud' });
  await assert.rejects(client.requestStatus(), /not reachable on the LAN/);
  client.statusAgent = () => undefined;
  await assert.rejects(client.requestStatus(), /not reachable on the LAN/);
  // on the LAN a dropped MQTT connection is not taken for off the LAN
  client.viaCloud = false;
  await assert.rejects(client.requestStatus(), /not connected/);
});

test('a partial cloud update is not taken as current state', async () => {
  const client = new BambuMQTTClient(config);
  client.viaCloud = true;
  for (const print of [{ mc_percent: 12 }, { gcode_state: 'RUNNING' }]) {
    client.statusAgent = () => fakeAgent({ ok: true, message: { print } });
    assert.equal(await client.requestCloudStatus(), null);
  }
});

test('off the LAN means the MQTT port does not open, not that MQTT failed', async (t) => {
  const server = net.createServer((socket) => socket.destroy()).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  // the port opens: on the LAN, even if MQTT itself then fails (busy printer, wrong access code)
  assert.equal(await lanReachable('127.0.0.1', server.address().port), true);
  // nothing listening there: not this printer's network
  const closed = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => closed.once('listening', r));
  const port = closed.address().port;
  await new Promise((r) => closed.close(r));
  assert.equal(await lanReachable('127.0.0.1', port), false);
});

test('a cloud report never certifies state for motion', async () => {
  const client = new BambuMQTTClient(config);
  client.viaCloud = true;
  client.statusAgent = () => fakeAgent({ ok: true, message: { print: { gcode_state: 'IDLE', sdcard: true, home_flag: 0, print_error: 0,
    nozzle_target_temper: 0, bed_target_temper: 0, command: 'push_status' } } });
  assert.equal(await client.requestInspectionStatus(), null);
});
