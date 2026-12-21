import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CloudAgent } from '../dist/cloud-agent.js';
import { jobName } from '../dist/tools/cloud.js';

process.env.BAMBU_STUDIO_BIN = '/nonexistent/bambu-studio'; // forces the native branch; resources are injected

test('job name defaults to the file name, made safe', () => {
  assert.equal(jobName(undefined, "/x/plate.3mf"), "plate");
  assert.equal(jobName(undefined, "/x/a\"b.gcode.3mf"), "a_b");
  assert.equal(jobName("   ", "/x/plate.3mf"), "plate"); // a blank name falls back to the file name
});

test('a user job name keeps non-ASCII text', () => {
  assert.equal(jobName("立方体🙂", "/x/y.3mf"), "立方体🙂");
});

test('a user job name with quotes or control characters is refused', () => {
  assert.throws(() => jobName('x"plate', "/x/y.3mf"), /quotes/);
  assert.throws(() => jobName("a\nb", "/x/y.3mf"));
});

test('CloudAgent request line keeps id and cmd', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-test-'));
  const lines = path.join(dir, 'lines');
  const script = path.join(dir, 'agent.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';
import readline from 'node:readline';
process.stdout.write('{"ready":true,"logged_in":true}\\n');
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  fs.appendFileSync(${JSON.stringify(lines)}, l + '\\n');
  process.stdout.write(JSON.stringify({ id: JSON.parse(l).id, ok: true }) + '\\n');
});
`);
  const prior = process.env.BAMBU_STUDIO_CONFIG;
  process.env.BAMBU_STUDIO_CONFIG = dir;
  const agent = new CloudAgent(process.execPath, async () => '/res', [script]);
  t.after(() => {
    agent.stop();
    if (prior === undefined) delete process.env.BAMBU_STUDIO_CONFIG; else process.env.BAMBU_STUDIO_CONFIG = prior;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const r = await agent.call('print', { id: 99, cmd: 'evil', name: 'n' }, 2000);
  const sent = JSON.parse(fs.readFileSync(lines, 'utf8'));
  assert.equal(sent.id, r.id);
  assert.equal(sent.cmd, 'print');
  assert.equal(sent.name, 'n');
});
