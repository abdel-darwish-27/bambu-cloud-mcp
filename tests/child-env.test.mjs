import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { privateCwd, toolPath } from '../dist/child-env.js';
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
