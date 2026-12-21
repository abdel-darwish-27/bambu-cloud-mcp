import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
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
  assert.match(editModelOutputPath('/tmp/part.stl'), /[/\\]part_edited\.stl$/);
  assert.match(editModelOutputPath('C:\\models\\thing.3MF'), /thing_edited\.stl$/);
  // paths are resolved, so compare against path.resolve on this platform (drive letters on Windows)
  assert.equal(editModelOutputPath('/tmp/part.bin'), resolve('/tmp/part.bin') + '_edited.stl');
  assert.equal(editModelOutputPath('/tmp/part.stl', '/out/done.stl'), resolve('/out/done.stl'));
});
