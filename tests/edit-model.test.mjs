import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { join, resolve } from 'node:path';
import { editModelOps, editModelOutputPath } from '../dist/tools/cloud.js';

test('edit_model operations are ordered scale -> scale_to_mm -> rotate -> lay_flat -> mirror -> extend', () => {
  const ops = editModelOps({
    extend_base_mm: 3, mirror: 'x', lay_flat: 'largest_face', rotate_deg: [10, 20, 30],
    scale_to_mm: { x: 30 }, scale_percent: 150,
  });
  assert.deepEqual(ops, [
    { scale_percent: 150 },
    { scale_to_mm: { x: 30 } },
    { rotate_deg: [10, 20, 30] },
    { lay_flat: 'largest_face' },
    { mirror: 'x' },
    { extend_base_mm: 3 },
  ]);
});

test('edit_model keeps an array scale_percent as-is', () => {
  assert.deepEqual(editModelOps({ scale_percent: [150, 100, 50] }), [{ scale_percent: [150, 100, 50] }]);
});

test('edit_model drops undefined operations and returns empty when none are set', () => {
  assert.deepEqual(editModelOps({}), []);
  assert.deepEqual(editModelOps({ rotate_deg: [90, 0, 0], mirror: undefined }), [{ rotate_deg: [90, 0, 0] }]);
});

test('edit_model output defaults to a _edited.stl next to the input', () => {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'em-'));
  assert.match(editModelOutputPath(join(d, 'part.stl')), /[/\\]part_edited\.stl$/);
  assert.match(editModelOutputPath(join(d, 'thing.3MF')), /thing_edited\.stl$/);
  // paths are resolved, so compare against path.resolve on this platform (drive letters on Windows)
  assert.equal(editModelOutputPath(join(d, 'part.bin')), resolve(join(d, 'part.bin')) + '_edited.stl');
  assert.equal(editModelOutputPath(join(d, 'part.stl'), join(d, 'done.stl')), resolve(join(d, 'done.stl')));
});

test('editModelOutputPath rejects hostile output names', () => {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'em-'));
  for (const n of ['model.stl:x.stl', 'CON.stl']) assert.throws(() => editModelOutputPath(join(d, 'in.stl'), join(d, n)), /Unsafe file name/, n);
});

const tmpDir = () => fs.mkdtempSync(join(os.tmpdir(), 'em-'));

test('editModelOutputPath rejects outputs outside the allowed folders', () => {
  const d = tmpDir();
  const bad = process.platform === 'win32' ? 'C:\\x.stl' : '/etc/passwd.stl';
  assert.throws(() => editModelOutputPath(join(d, 'in.stl'), bad), /next to the input or under/);
});

test('editModelOutputPath rejects non-stl outputs', () => {
  const d = tmpDir();
  assert.throws(() => editModelOutputPath(join(d, 'in.stl'), join(d, 'x.txt')), /\.stl/);
});

const canSymlink = (() => { try { const d = fs.mkdtempSync(join(os.tmpdir(), 'sl-')); fs.symlinkSync(d, join(d, 'l')); return true; } catch { return false; } })();

test('editModelOutputPath rejects existing outputs, including symlinks', () => {
  const d = tmpDir();
  fs.writeFileSync(join(d, 'x.stl'), 'a');
  assert.throws(() => editModelOutputPath(join(d, 'in.stl'), join(d, 'x.stl')), /already exists/);
  if (!canSymlink) return;
  fs.symlinkSync(join(d, 'nowhere'), join(d, 'dangling.stl'));
  assert.throws(() => editModelOutputPath(join(d, 'in.stl'), join(d, 'dangling.stl')), /already exists/);
});

test('editModelOutputPath default gets a numeric suffix when taken', () => {
  const d = tmpDir();
  const input = join(d, 'part.stl');
  assert.equal(editModelOutputPath(input), join(d, 'part_edited.stl'));
  fs.writeFileSync(join(d, 'part_edited.stl'), 'a');
  assert.equal(editModelOutputPath(input), join(d, 'part_edited-2.stl'));
  fs.writeFileSync(join(d, 'part_edited-2.stl'), 'a');
  assert.equal(editModelOutputPath(input), join(d, 'part_edited-3.stl'));
});
