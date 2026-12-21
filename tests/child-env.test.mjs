import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { curlRequest, privateCwd, toolPath } from '../dist/child-env.js';
import { analyzeModelArgs, runFfmpegHelper, sliceOutDir } from '../dist/tools/cloud.js';
import { findPython } from '../dist/python.js';
import { resolveStudio } from '../dist/studio.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'child-env-test-'));

test('privateCwd is a private folder under BAMBU_MCP_CONFIG_DIR', (t) => {
  const cfg = process.env.BAMBU_MCP_CONFIG_DIR;
  const base = tmp();
  process.env.BAMBU_MCP_CONFIG_DIR = base;
  t.after(() => { if (cfg === undefined) delete process.env.BAMBU_MCP_CONFIG_DIR; else process.env.BAMBU_MCP_CONFIG_DIR = cfg; });
  assert.equal(privateCwd(), path.join(base, 'tmp'));
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(base, 'tmp')).mode & 0o777, 0o700);
});

test('toolPath returns the absolute exe on win32', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'curl.exe'), '');
  const env = { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  assert.equal(toolPath('curl', env, 'win32'), path.join(dir, 'curl.exe'));
});

test('toolPath ignores curl.bat', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'curl.bat'), '');
  assert.throws(() => toolPath('curl', { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' }, 'win32'), /curl\.exe not found/);
});

test('on Windows without ffmpeg.exe a camera helper is not started: the run fails with that message', async () => {
  // a started helper would answer differently (Python's own error, another exit code)
  const r = await runFfmpegHelper('lan_camera.py', ['unused.jpg'], 5000, { PATH: tmp(), PATHEXT: '.EXE' }, 'win32');
  assert.deepEqual(r, { code: 127, out: '{"ok":false,"error":"ffmpeg.exe not found on PATH"}', err: 'ffmpeg.exe not found on PATH' });
});

test('toolPath leaves posix names alone', () => {
  assert.equal(toolPath('ffmpeg', { PATH: '' }, 'linux'), 'ffmpeg');
  assert.equal(toolPath('curl', { PATH: '' }, 'darwin'), 'curl');
});

test('findPython win32 never returns a bare BAMBU_PYTHON', () => {
  const env = { PATH: '', BAMBU_PYTHON: 'python.exe', LOCALAPPDATA: tmp(), SystemRoot: tmp() };
  const ran = [];
  const exec = (bin) => { ran.push(bin); throw new Error('no'); };
  assert.throws(() => findPython(env, 'win32', exec), /Python 3 not found/);
  assert.ok(!ran.includes('python.exe') && !ran.includes('python'), `ran a bare name: ${ran}`);
  const dir = tmp();
  const real = path.join(dir, 'python.exe');
  fs.writeFileSync(real, '');
  assert.equal(findPython({ ...env, PATH: dir, PATHEXT: '.EXE', BAMBU_PYTHON: 'python' }, 'win32', (bin) => { if (bin === real) return ''; throw new Error('no'); }), real);
});

test('resolveStudio win32 bare BAMBU_STUDIO_BIN not on PATH resolves to an absolute path', () => {
  const s = resolveStudio({ BAMBU_STUDIO_BIN: 'bambu-studio.exe', ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
    'C:\\Users\\u', () => undefined, () => false, 'win32');
  assert.equal(s.bin, 'C:\\Program Files\\Bambu Studio\\bambu-studio.exe');
});

test('source scan: no bare curl/ffmpeg spawns', () => {
  for (const f of ['src/hms.ts', 'src/tools/cloud.ts', 'src/tools/printables.ts']) {
    const src = fs.readFileSync(f, 'utf8');
    assert.ok(!/execFile\(\s*"(curl|ffmpeg)"|run\(\s*"ffmpeg"/.test(src), `${f} spawns a bare name`);
  }
});

test('privateCwd anchors a relative BAMBU_MCP_CONFIG_DIR at the home folder', (t) => {
  const cfg = process.env.BAMBU_MCP_CONFIG_DIR;
  process.env.BAMBU_MCP_CONFIG_DIR = path.join('.rel-cfg-test', String(process.pid));
  const expected = path.join(os.homedir(), '.rel-cfg-test');
  t.after(() => {
    fs.rmSync(expected, { recursive: true, force: true });
    if (cfg === undefined) delete process.env.BAMBU_MCP_CONFIG_DIR; else process.env.BAMBU_MCP_CONFIG_DIR = cfg;
  });
  const dir = privateCwd();
  assert.ok(path.isAbsolute(dir));
  assert.ok(dir.startsWith(expected + path.sep), dir);
});

test('curlRequest resolves as a failed request when curl.exe is missing on win32', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'curl.bat'), '');
  const r = await curlRequest(['-s', 'http://localhost'], 1000, '', { PATH: dir, PATHEXT: '.EXE;.BAT' }, 'win32');
  assert.equal(r.status, 0);
  assert.match(r.body.toString(), /curl\.exe not found/);
});

test('curlRequest sends what it is given on stdin, so --config - headers stay off the command line', { skip: spawnSync('curl', ['--version']).error ? 'no curl' : false }, async () => {
  const srv = createServer((req, res) => res.end(req.headers.authorization || '')).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  try {
    const args = ['-s', '-w', '\n%{http_code} %{content_type}', '--config', '-', `http://127.0.0.1:${srv.address().port}/`];
    const r = await curlRequest(args, 10000, 'header = "Authorization: Bearer t0k"\n');
    assert.equal(r.status, 200);
    assert.equal(r.body.toString(), 'Bearer t0k');
    assert.ok(!args.some((a) => a.includes('t0k')));
  } finally { srv.close(); }
});

test('slice output folder and analyze_model file are made absolute', () => {
  assert.equal(sliceOutDir('rel/out', 'x'), path.resolve('rel/out'));
  assert.ok(path.isAbsolute(sliceOutDir(undefined, 'x')));
  const args = analyzeModelArgs('models/a.stl', '/tmp/p.png');
  assert.equal(args[1], path.resolve('models/a.stl'));
});
