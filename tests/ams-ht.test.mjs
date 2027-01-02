import assert from 'node:assert/strict';
import test from 'node:test';
import { amsMappingInput, mappingArrays, resolveMapping } from '../dist/ams-mapping.js';
import { assessFilament, slotLabel } from '../dist/print-preflight.js';

test('an AMS HT tray is unit 128, slot 0, as Bambu Studio sends it', () => {
  const m = resolveMapping({ 1: 128 }, [1], 1);
  assert.deepEqual(mappingArrays(m, 1), { ams_mapping: [128], ams_mapping2: [{ ams_id: 128, slot_id: 0 }] });
  assert.equal(slotLabel(128), 'AMS HT 1');
  for (const bad of [16, 32, 127, 136, 253]) assert.throws(() => amsMappingInput.parse({ 1: bad }));
});

const status = { _ams_age_seconds: 1, ams: { ams: [
  { id: '0', tray: [{ id: '3', tray_type: 'PLA', tray_color: '000000FF' }] },
  { id: '128', tray: [{ id: '0', tray_type: 'PETG', tray_color: '000000FF' }] }] } };

test('preflight reads and suggests the AMS HT spool', () => {
  const slice = { filament_type: 'PETG', filament_color: '#000000', estimated_g: 25 };
  assert.deepEqual([assessFilament(slice, status).slot, assessFilament(slice, status, 128).mismatch], [128, false]);
  assert.equal(assessFilament({ ...slice, filament_type: 'PLA' }, status, 128).mismatch, true);
});
