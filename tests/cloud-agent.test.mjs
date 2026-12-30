import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { privateCwd } from '../dist/child-env.js';
import { CloudAgent, defaultAgentPath, flatpakAgentArgs, regionToCountryCode, studioCountryCode } from '../dist/cloud-agent.js';

// a stand-in agent: records each spawn, prints the ready line (CRLF, as a Windows text-mode stdout would), then idles.
// A Node script run by process.execPath, so it spawns the same way on Windows.
function fakeAgent() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-test-'));
  const mark = path.join(dir, 'spawns');
  const script = path.join(dir, 'agent.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(mark)}, 'x\\n');
fs.writeFileSync(${JSON.stringify(path.join(dir, 'cwd'))}, process.cwd());
fs.writeFileSync(${JSON.stringify(path.join(dir, 'cfg'))}, process.env.BAMBU_CFG + '\\n' + process.env.BAMBU_RES);
fs.writeFileSync(${JSON.stringify(path.join(dir, 'country'))}, process.env.BAMBU_COUNTRY ?? '');
process.stdout.write('{"ready":true,"logged_in":true}\\r\\n');
process.stdin.resume();
`);
  const cwdFile = path.join(dir, 'cwd');
  const spawns = () => (fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8').split('\n').filter(Boolean).length : 0);
  return { bin: process.execPath, args: [script], spawns, cwd: () => fs.readFileSync(cwdFile, 'utf8'), cfg: () => fs.readFileSync(path.join(dir, 'cfg'), 'utf8').split('\n'), country: () => fs.readFileSync(path.join(dir, 'country'), 'utf8') };
}
const deferred = () => { let resolve; const promise = new Promise((r) => (resolve = r)); return { promise, resolve }; };
const settle = () => new Promise((r) => setTimeout(r, 150));

process.env.BAMBU_STUDIO_BIN = '/nonexistent/bambu-studio'; // forces the native branch; resources are injected

test('regionToCountryCode follows Bambu Studio region mapping', () => {
  for (const region of ['China', 'CHN']) assert.equal(regionToCountryCode(region), 'CN');
  for (const region of ['USA', 'Europe', 'North America']) assert.equal(regionToCountryCode(region), 'US');
  for (const region of ['Asia-Pacific', 'another region']) assert.equal(regionToCountryCode(region), 'Others');
  assert.equal(regionToCountryCode(' China '), 'CN');
  for (const region of ['', '  ', undefined, null, 123, {}]) assert.equal(regionToCountryCode(region), undefined);
});

test('studioCountryCode reads the region and ignores missing or invalid config', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-country-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'BambuStudio.conf');
  assert.equal(studioCountryCode(dir), undefined);
  fs.writeFileSync(config, 'header\n{"app":{"region":"China"}}');
  assert.equal(studioCountryCode(dir), 'CN');
  fs.writeFileSync(config, '{"app":{"region":"Europe"}}');
  assert.equal(studioCountryCode(dir), 'US');
  fs.writeFileSync(config, '{"app":{}}');
  assert.equal(studioCountryCode(dir), undefined);
  fs.writeFileSync(config, '{invalid json');
  assert.equal(studioCountryCode(dir), undefined);
});

test('native agent derives country from Studio config and respects explicit env', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-country-'));
  fs.writeFileSync(path.join(dir, 'BambuStudio.conf'), '{"app":{"region":"China"}}');
  const prior = process.env;
  process.env = { ...prior, BAMBU_STUDIO_CONFIG: dir };
  delete process.env.BAMBU_COUNTRY;
  const { bin, args, country } = fakeAgent();
  const agent = new CloudAgent(bin, async () => '/res', args);
  t.after(() => {
    agent.stop();
    process.env = prior;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await agent.call('x', {}, 300);
  assert.equal(country(), 'CN');
  agent.stop();
  process.env.BAMBU_COUNTRY = 'US';
  await agent.call('x', {}, 300);
  assert.equal(country(), 'US');
});

test('stop() while resources are pending means nothing is spawned', async () => {
  const { bin, args, spawns } = fakeAgent();
  const d = deferred();
  const agent = new CloudAgent(bin, () => d.promise, args);
  const call = agent.call('x');
  agent.stop();
  d.resolve('/res');
  await assert.rejects(call, /could not start/);
  await settle();
  assert.equal(spawns(), 0);
});

test('a superseded start does not spawn or clobber the newer one', async t => {
  const { bin, args, spawns } = fakeAgent();
  const ds = [deferred(), deferred()];
  let n = 0;
  const agent = new CloudAgent(bin, () => ds[n++].promise, args);
  t.after(() => agent.stop());
  const a = agent.call('x');
  a.catch(() => {});
  agent.stop();
  const b = agent.call('x', {}, 500);
  ds[1].resolve('/res');
  await settle();
  ds[0].resolve('/res'); // the old start finishes last
  await assert.rejects(a, /could not start/);
  // The request timer starts only after the fake agent reports ready.
  assert.match((await b).error, /timed out/);
  assert.equal(spawns(), 1);
});

// the arg list main passed to flatpak, before overrides existed
const MAIN_ARGS = (bin, home, uuid, extra = []) => [
  'run', `--command=${bin}`, `--filesystem=${path.dirname(bin)}`, `--filesystem=${home}`,
  `--env=BAMBU_SLICER_UUID=${uuid}`, ...extra, 'com.bambulab.BambuStudio',
];

test('flatpak args without overrides equal main', () => {
  const o = { home: '/h', uuid: 'u1', accessCode: '' };
  assert.deepEqual(flatpakAgentArgs('/a/agent', {}, o), MAIN_ARGS('/a/agent', '/h', 'u1'));
  assert.deepEqual(flatpakAgentArgs('/a/agent', { BAMBU_AGENT_LOG: '/l' }, { ...o, accessCode: 'c' }),
    MAIN_ARGS('/a/agent', '/h', 'u1', ['--env-fd=3', '--env=BAMBU_AGENT_DEBUG=1']));
});

test('flatpak args forward country, prefer explicit env, and omit an unset country', () => {
  const options = { home: '/h', uuid: 'u1', accessCode: '' };
  assert.deepEqual(flatpakAgentArgs('/a/agent', {}, options), MAIN_ARGS('/a/agent', '/h', 'u1'));
  assert.deepEqual(flatpakAgentArgs('/a/agent', { BAMBU_COUNTRY: 'CN' }, options),
    MAIN_ARGS('/a/agent', '/h', 'u1', ['--env=BAMBU_COUNTRY=CN']));
  assert.deepEqual(flatpakAgentArgs('/a/agent', {}, { ...options, country: 'US' }),
    MAIN_ARGS('/a/agent', '/h', 'u1', ['--env=BAMBU_COUNTRY=US']));
  assert.deepEqual(flatpakAgentArgs('/a/agent', { BAMBU_COUNTRY: 'CN' }, { ...options, country: 'US' }),
    MAIN_ARGS('/a/agent', '/h', 'u1', ['--env=BAMBU_COUNTRY=CN']));
  assert.deepEqual(flatpakAgentArgs('/a/agent', { BAMBU_COUNTRY: '  ' }, { ...options, country: 'US' }),
    MAIN_ARGS('/a/agent', '/h', 'u1', ['--env=BAMBU_COUNTRY=US']));
});

test('flatpak args pass config/resources overrides; access code never in args', () => {
  const a = flatpakAgentArgs('/a/agent', { BAMBU_STUDIO_CONFIG: '/c', BAMBU_STUDIO_RESOURCES: '/r' }, { home: '/h', uuid: 'u1', accessCode: 'secret' });
  assert.deepEqual(a, MAIN_ARGS('/a/agent', '/h', 'u1', ['--env-fd=3', '--filesystem=/c', '--env=BAMBU_CFG=/c', '--filesystem=/r', '--env=BAMBU_RES=/r']));
  assert.ok(!a.join(' ').includes('secret'));
});

test('Mac agent discovery requires explicit opt-in and a native plugin, and respects LAN mode', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-agent-'));
  const prior = process.env;
  t.after(() => {
    process.env = prior;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env = { ...prior, BAMBU_AGENT_BIN: path.join(dir, 'agent'), BAMBU_STUDIO_CONFIG: dir };
  delete process.env.BAMBU_MAC_AGENT;
  fs.mkdirSync(path.join(dir, 'plugins'));
  fs.writeFileSync(process.env.BAMBU_AGENT_BIN, '');
  fs.writeFileSync(path.join(dir, 'plugins', 'libbambu_networking.so'), '');
  assert.equal(CloudAgent.available('linux'), true);
  assert.equal(CloudAgent.available('darwin'), false);
  process.env.BAMBU_MAC_AGENT = '1';
  assert.equal(CloudAgent.available('darwin'), false);
  fs.writeFileSync(path.join(dir, 'plugins', 'libbambu_networking.dylib'), '');
  assert.equal(CloudAgent.available('darwin'), true);
  delete process.env.BAMBU_MAC_AGENT;
  assert.equal(CloudAgent.available('darwin'), false);
  process.env.BAMBU_MAC_AGENT = '1';
  process.env.BAMBU_TRANSPORT = 'lan';
  const { getCloudAgent } = await import('../dist/cloud-agent.js');
  assert.equal(getCloudAgent(), undefined);
});

// The Windows networking plugin prints "use_count = N" to stdout before and between JSON lines.
test('a CRLF reply line from the agent is parsed, and plugin noise on stdout is skipped', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-test-'));
  const script = path.join(dir, 'agent.mjs');
  fs.writeFileSync(script, `import readline from 'node:readline';
process.stdout.write('use_count = 4\\r\\n{"ready":true,"logged_in":true}\\r\\n');
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  process.stdout.write('use_count = 5\\r\\n' + JSON.stringify({ id: JSON.parse(l).id, ok: true, path: 'C:\\\\x' }) + '\\r\\n');
});
`);
  const agent = new CloudAgent(process.execPath, async () => '/res', [script]);
  t.after(() => agent.stop());
  assert.deepEqual(await agent.call('check'), { id: 1, ok: true, path: 'C:\\x' });
});

test('Windows agent binary is bambu_agent.exe', (t) => {
  const prior = process.env.BAMBU_AGENT_BIN;
  t.after(() => { if (prior === undefined) delete process.env.BAMBU_AGENT_BIN; else process.env.BAMBU_AGENT_BIN = prior; });
  delete process.env.BAMBU_AGENT_BIN;
  assert.equal(path.basename(defaultAgentPath('win32')), 'bambu_agent.exe');
  assert.equal(path.basename(defaultAgentPath('linux')), 'bambu_agent');
  assert.equal(path.basename(defaultAgentPath('darwin')), 'bambu_agent');
  process.env.BAMBU_AGENT_BIN = 'D:\\agent.exe';
  assert.equal(defaultAgentPath('win32'), 'D:\\agent.exe');
});

test('Windows agent discovery requires BAMBU_WIN_AGENT=1 and bambu_networking.dll', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-agent-'));
  const prior = process.env;
  t.after(() => {
    process.env = prior;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env = { ...prior, BAMBU_AGENT_BIN: path.join(dir, 'agent.exe'), BAMBU_STUDIO_CONFIG: dir };
  delete process.env.BAMBU_WIN_AGENT;
  fs.mkdirSync(path.join(dir, 'plugins'));
  fs.writeFileSync(process.env.BAMBU_AGENT_BIN, '');
  fs.writeFileSync(path.join(dir, 'plugins', 'libbambu_networking.so'), '');
  process.env.BAMBU_WIN_AGENT = '1';
  assert.equal(CloudAgent.available('win32'), false); // a Linux plugin does not count
  fs.writeFileSync(path.join(dir, 'plugins', 'bambu_networking.dll'), '');
  assert.equal(CloudAgent.available('win32'), true);
  for (const v of [undefined, '0', 'true']) {
    if (v === undefined) delete process.env.BAMBU_WIN_AGENT; else process.env.BAMBU_WIN_AGENT = v;
    assert.equal(CloudAgent.available('win32'), false);
  }
  // the Windows opt-in does not gate Linux
  assert.equal(CloudAgent.available('linux'), true);
  fs.rmSync(process.env.BAMBU_AGENT_BIN);
  process.env.BAMBU_WIN_AGENT = '1';
  assert.equal(CloudAgent.available('win32'), false);
});

test('the agent starts in the private folder, not the project folder', async (t) => {
  const { bin, args, cwd } = fakeAgent();
  const prev = process.env.BAMBU_MCP_CONFIG_DIR;
  process.env.BAMBU_MCP_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cfg-'));
  const agent = new CloudAgent(bin, async () => '/res', args);
  t.after(() => {
    agent.stop();
    if (prev === undefined) delete process.env.BAMBU_MCP_CONFIG_DIR; else process.env.BAMBU_MCP_CONFIG_DIR = prev;
  });
  await agent.call('x', {}, 300);
  assert.equal(fs.realpathSync(cwd()), fs.realpathSync(privateCwd()));
});

test('every spawn and execFile in src sets a cwd', () => {
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.ts') ? [path.join(d, e.name)] : []));
  for (const f of walk('src')) {
    if (f.endsWith('camera-preview.ts')) continue; // sets cwd to its profile folder
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/\b(?:spawn|execFile|execFileSync)\(/g)) {
      if (/import/.test(src.slice(src.lastIndexOf('\n', m.index) + 1, m.index))) continue;
      assert.match(src.slice(m.index, m.index + 400), /cwd/, `${f}: ${src.slice(m.index, m.index + 50)}`);
    }
  }
});

test('a relative BAMBU_AGENT_BIN resolves against the server cwd', () => {
  const prev = process.env.BAMBU_AGENT_BIN;
  process.env.BAMBU_AGENT_BIN = path.join('rel', 'bambu_agent');
  try { assert.equal(defaultAgentPath(), path.resolve('rel', 'bambu_agent')); }
  finally { if (prev === undefined) delete process.env.BAMBU_AGENT_BIN; else process.env.BAMBU_AGENT_BIN = prev; }
});

test('relative BAMBU_STUDIO_CONFIG and BAMBU_STUDIO_RESOURCES reach the agent as absolute paths', async (t) => {
  const { bin, args, cfg } = fakeAgent();
  const prev = { c: process.env.BAMBU_STUDIO_CONFIG, r: process.env.BAMBU_STUDIO_RESOURCES, m: process.env.BAMBU_MCP_CONFIG_DIR };
  process.env.BAMBU_MCP_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cfg-'));
  process.env.BAMBU_STUDIO_CONFIG = path.join('rel', 'cfg');
  process.env.BAMBU_STUDIO_RESOURCES = path.join('rel', 'res');
  const agent = new CloudAgent(bin, undefined, args);
  t.after(() => {
    agent.stop();
    for (const [k, v] of [['BAMBU_STUDIO_CONFIG', prev.c], ['BAMBU_STUDIO_RESOURCES', prev.r], ['BAMBU_MCP_CONFIG_DIR', prev.m]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  await agent.call('x', {}, 300);
  assert.deepEqual(cfg(), [path.resolve('rel', 'cfg'), path.resolve('rel', 'res')]);
});
