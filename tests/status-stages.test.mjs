import assert from 'node:assert/strict';
import test from 'node:test';
import { registerStatusTools } from '../dist/tools/status.js';

test('print stages above 21 have names, pauses included', async () => {
  let handler, stage;
  const server = { tool: (name, description, schema, callback) => { if (name === 'get_status') handler = callback; } };
  const printer = { config: { id: 'test', model: 'X2D' }, mqtt: { getCachedStatus: () => ({ gcode_state: 'RUNNING', stg_cur: stage }) } };
  registerStatusTools(server, { resolvePrinters: () => [printer] });
  for (const [n, name] of [[35, 'Pause (nozzle clog)'], [73, 'Build plate alignment detection'], [999, 'Unknown stage: 999']]) {
    stage = n;
    const text = (await handler({ format: 'markdown' })).content[0].text;
    assert.ok(text.includes(name), `${n}: ${text}`);
  }
});
