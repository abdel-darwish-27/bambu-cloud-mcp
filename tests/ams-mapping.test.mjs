import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pythonBin } from '../dist/python.js';
import { amsMappingInput, amsTrayInput, isAmsTraySlot, mappingArrays, mappingObject, resolveMapping, selectionKey, trayToAmsCoord, unitAmsType, unitTraySlot } from '../dist/ams-mapping.js';
import { assessFilament, slotLabel } from '../dist/print-preflight.js';
import { PrintRecipes } from '../dist/print-recipes.js';
import { registerCloudTools, setStartPollMs } from '../dist/tools/cloud.js';
setStartPollMs(1);

const none = { ams_id: 255, slot_id: 255 };

test('rack slots, types and local tray coordinates follow Bambu Studio', () => {
  for (const [amsId, offset, type] of [[32, 28, 6], [33, 37, 7]]) {
    const unit = { id: String(amsId), info: `24000100${type}` };
    assert.equal(unitAmsType(unit), type);
    assert.equal(unitAmsType({ id: String(amsId) }), type);
    for (let local = 0; local < 9; local++) {
      const slot = offset + local;
      assert.equal(isAmsTraySlot(slot), true);
      assert.equal(amsTrayInput.parse(slot), slot);
      assert.equal(amsMappingInput.parse({ 1: slot })[1], slot);
      assert.deepEqual(trayToAmsCoord(slot), { ams_id: amsId, slot_id: local });
      assert.equal(unitTraySlot(unit, String(local)), slot);
      assert.equal(unitTraySlot({ id: String(amsId) }, local), slot);
      assert.equal(slotLabel(slot), `${amsId === 32 ? 'Rack ' : 'Rack B'}${local + 1}`);
      const arrays = mappingArrays(resolveMapping({ 2: slot }, [2], 3), 3);
      assert.deepEqual(arrays.ams_mapping, [-1, slot, -1]);
      assert.deepEqual(arrays.ams_mapping2, [none, { ams_id: amsId, slot_id: local }, none]);
    }
    assert.equal(unitTraySlot(unit, '9'), undefined);
  }
  assert.equal(unitAmsType({ id: '32', info: '240001007' }), 7);
  assert.equal(unitAmsType({ id: '3' }), undefined);
  assert.equal(unitAmsType({ id: '32', info: 'invalid' }), undefined);
  assert.equal(unitTraySlot({ id: '0' }, '3'), 3);
  assert.equal(unitTraySlot({ id: '3' }, '0'), 12);
  assert.equal(unitTraySlot({ id: '32', info: '240001007' }, '0'), 37);
  assert.equal(unitTraySlot({ id: '2', info: '240001006' }, '8'), 36);
  assert.equal(unitTraySlot({ id: '128' }, '0'), undefined);
  assert.deepEqual(trayToAmsCoord(254), { ams_id: 254, slot_id: 0 });
  assert.deepEqual(trayToAmsCoord(255), { ams_id: 255, slot_id: 0 });
  for (const invalid of [-1, 1.5, ...Array.from({ length: 12 }, (_, index) => index + 16),
    ...Array.from({ length: 208 }, (_, index) => index + 46), 256, NaN]) {
    assert.equal(isAmsTraySlot(invalid), false, String(invalid));
    assert.equal(amsTrayInput.safeParse(invalid).success, false, String(invalid));
    assert.equal(amsMappingInput.safeParse({ 1: invalid }).success, false, String(invalid));
    assert.throws(() => trayToAmsCoord(invalid), RangeError);
  }
  assert.equal(amsTrayInput.safeParse(254).success, false);
  assert.equal(amsMappingInput.safeParse({ 1: 254, 2: 255 }).success, true);
  assert.deepEqual(trayToAmsCoord(15), { ams_id: 3, slot_id: 3 });
});

test('H3C rack trays auto-match uniquely and explicit selection checks material and colour', () => {
  const unit = { id: '32', info: '240001006', tray: Array.from({ length: 9 }, (_, index) => ({
    id: String(index), tray_type: index === 4 ? 'PETG' : 'PLA',
    tray_color: index === 4 ? '00AE42FF' : `${index.toString(16).padStart(2, '0')}0000FF`,
  })) };
  const status = { _ams_age_seconds: 0, ams: { ams: [unit] } };
  const slice = { filament_type: 'PETG', filament_color: '#00AE42' };
  assert.equal(assessFilament(slice, status).slot, 32);
  assert.equal(assessFilament(slice, status, 32).mismatch, false);
  assert.equal(assessFilament(slice, status, 28).mismatch, true);
  assert.equal(assessFilament(slice, { ...status, _ams_age_seconds: 6 }).slot, undefined);
  const b = { _ams_age_seconds: 0, ams: { ams: [{ ...unit, id: '33', info: '240001007' }] } };
  assert.equal(assessFilament(slice, b).slot, 41);
});

test('a two-colour job builds exactly the arrays Bambu Studio sent to an H2C', () => {
  // project with 16 filaments; filament 2 -> AMS 3 slot 2 (tray 9, C2), filament 5 -> AMS 1 slot 4 (tray 3, A4)
  const { ams_mapping, ams_mapping2 } = mappingArrays(resolveMapping({ 2: 9, 5: 3 }, [2, 5], 16), 16);
  assert.deepEqual(ams_mapping, [-1, 9, -1, -1, 3, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1]);
  assert.deepEqual(ams_mapping2, [none, { ams_id: 2, slot_id: 1 }, none, none, { ams_id: 0, slot_id: 3 }, ...Array(11).fill(none)]);
});

test('a single filament 1 mapping matches the legacy single-slot arrays', () => {
  const { ams_mapping, ams_mapping2 } = mappingArrays(resolveMapping({ 1: 6 }, [1], 1), 1);
  assert.deepEqual(ams_mapping, [6]);
  assert.deepEqual(ams_mapping2, [{ ams_id: 1, slot_id: 2 }]);
});

test('every used filament needs a tray and nothing else may have one', () => {
  assert.throws(() => resolveMapping({ 2: 9 }, [2, 5], 16), /Choose a tray for filament 5/);
  assert.throws(() => resolveMapping({ 2: 9, 5: 3, 7: 1 }, [2, 5], 16), /does not use filament 7/);
  assert.throws(() => resolveMapping({ 2: 9, 5: 3, 17: 1 }, [2, 5], 16), /there is no filament 17/);
  assert.throws(() => resolveMapping({ 2: 16, 5: 3 }, [2, 5], 16));
  assert.throws(() => resolveMapping({ 0: 1 }, [1], 1));
  assert.throws(() => resolveMapping({ a: 1 }, [1], 1));
  assert.throws(() => resolveMapping({ 2: 1.5, 5: 3 }, [2, 5], 16));
  assert.throws(() => resolveMapping({ 1: 0 }, [], 0), /does not list which filaments/);
  // two filaments may share a tray, as in Bambu Studio
  assert.deepEqual(mappingObject(resolveMapping({ 5: 3, 2: 3 }, [2, 5], 5)), { 2: 3, 5: 3 });
});

test('the preview binding ignores key order and tells the legacy tray from a mapping', () => {
  assert.equal(selectionKey(undefined, resolveMapping({ 5: 3, 2: 9 }, [2, 5], 5)), selectionKey(undefined, resolveMapping({ 2: 9, 5: 3 }, [2, 5], 5)));
  assert.notEqual(selectionKey(undefined, resolveMapping({ 2: 9, 5: 3 }, [2, 5], 5)), selectionKey(undefined, resolveMapping({ 2: 3, 5: 9 }, [2, 5], 5)));
  assert.equal(selectionKey(undefined, undefined), 'slot:0');
  assert.notEqual(selectionKey(3, undefined), selectionKey(undefined, resolveMapping({ 1: 3 }, [1], 1)));
});

test('preflight_print and print_file map every filament of a multi-colour plate', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bambu-mapping-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'two-colour.3mf');
  execFileSync(pythonBin(), ['-c', `import json, zipfile, sys
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('Metadata/plate_1.gcode', '; fixture\\nG1 X0 Y0 Z0.2\\n')
    z.writestr('Metadata/project_settings.config', json.dumps({'filament_colour': ['#FFFFFF'] * 16}))
    z.writestr('Metadata/slice_info.config', '<config><plate><metadata key="index" value="1"/>'
        '<filament id="2" type="PLA" color="#D6001C" used_g="4.5"/><filament id="5" type="PLA" color="#00AE42" used_g="20"/></plate></config>')
`, file]);
  const tray = (id, color) => ({ id: String(id), tray_type: 'PLA', tray_color: `${color}FF` });
  // red in C2 (tray 9), green in A4 (tray 3)
  const status = { gcode_state: 'IDLE', _ams_age_seconds: 0, ams: { ams: [
    { id: '0', tray: [tray(0, 'FFFFFF'), tray(3, '00AE42')] }, { id: '2', tray: [tray(1, 'D6001C')] }] } };
  const tools = new Map();
  const sent = [];
  const agent = { setAccessCode() {}, call: async (cmd, args) => { sent.push({ cmd, args }); return { ok: true, result: 0 }; } };
  registerCloudTools({
    tool: (name, _description, _schema, handler) => tools.set(name, handler),
    registerTool: (name, _config, handler) => tools.set(name, handler),
  }, {
    resolvePrinters: () => [{ config: { id: 'h2c', name: 'H2C', serialNumber: 'SERIAL', host: '', accessCode: '' }, mqtt: { requestStatus: async () => status } }],
  }, new PrintRecipes(join(dir, 'recipes')), undefined, () => undefined, () => agent);
  const invoke = async (name, args = {}) => { const result = await tools.get(name)(args); return { error: result.isError, text: result.content[0].text }; };
  const options = (text) => JSON.parse(text.match(/Review these print options: (\{.*\})/)[1]);

  // without a mapping: suggestions from unique material and colour matches
  const suggested = await invoke('preflight_print', { file });
  assert.match(suggested.text, /uses filament 2, 5 of 16 in the project/);
  assert.match(suggested.text, /Filament 2: PLA · #D6001C · 4\.5 g -> suggested tray C2 \(index 9\)/);
  assert.match(suggested.text, /AMS mapping \(filament -> tray\): 2 -> C2, 5 -> A4/);
  assert.match(suggested.text, /Estimated filament: 24\.5 g in total/);
  assert.deepEqual(options(suggested.text).ams_mapping, { 2: 9, 5: 3 });

  // the legacy single tray is refused for this plate, on both tools
  assert.match((await invoke('preflight_print', { file, ams_slot: 3 })).text, /uses filament 2, 5\. Pass ams_mapping/);
  assert.match((await invoke('print_file', { file, ams_slot: 3, preview_id: 'x' })).text, /Pass ams_mapping/);
  assert.match((await invoke('preflight_print', { file, ams_mapping: { 2: 9 } })).text, /Choose a tray for filament 5/);
  assert.match((await invoke('preflight_print', { file, ams_mapping: { 2: 9, 5: 3 }, ams_slot: 1 })).text, /not both/);
  assert.match((await invoke('preflight_print', { file, ams_mapping: { 2: 9, 5: 3 }, remaining_g: 50 })).text, /Omit it with ams_mapping/);
  assert.match((await invoke('save_print_recipe', { name: 'two', file, ams_slot: 0 })).text, /filament 1 only/);

  // an explicit mapping that differs from the AMS is shown with its warning and can still be sent
  const swapped = await invoke('preflight_print', { file, ams_mapping: { 2: 3, 5: 9 } });
  assert.doesNotMatch(swapped.text, /Review these print options/);
  const warned = swapped.text.match(/Only after checking the warning above with the user: preview_id ([0-9a-f-]{36})/)[1];
  assert.match((await invoke('print_file', { file, ams_mapping: { 2: 9, 5: 3 }, preview_id: warned })).text, /differ from the preview/);

  // print_file must repeat the exact mapping (any key order) and sends Studio's arrays
  const review = options((await invoke('preflight_print', { file, ams_mapping: { 5: 3, 2: 9 } })).text);
  assert.equal(sent.length, 0);
  const result = await invoke('print_file', { file, ams_mapping: { 5: 3, 2: 9 }, preview_id: review.preview_id });
  assert.notEqual(result.error, true, result.text);
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0].args.ams_mapping), [-1, 9, -1, -1, 3, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1]);
  assert.deepEqual(JSON.parse(sent[0].args.ams_mapping2)[1], { ams_id: 2, slot_id: 1 });
  assert.deepEqual(JSON.parse(sent[0].args.ams_mapping2)[4], { ams_id: 0, slot_id: 3 });
  assert.match((await invoke('print_file', { file, ams_mapping: { 2: 9, 5: 3 }, preview_id: review.preview_id })).text, /Run preflight_print first/, 'once only');
});

test('a single-filament plate still sends only the legacy slot', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bambu-mapping-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'one.3mf');
  execFileSync(pythonBin(), ['-c', `import zipfile, sys
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('Metadata/plate_1.gcode', '; fixture\\n')
    z.writestr('Metadata/slice_info.config', '<config><plate><metadata key="index" value="1"/><filament id="1" type="PLA" color="#00AE42" used_g="3"/></plate></config>')
`, file]);
  const status = { gcode_state: 'IDLE', _ams_age_seconds: 0, ams: { ams: [{ id: '0', tray: [{ id: '2', tray_type: 'PLA', tray_color: '00AE42FF' }] }] } };
  const tools = new Map();
  const sent = [];
  registerCloudTools({ tool: (name, _d, _s, handler) => tools.set(name, handler), registerTool: (name, _c, handler) => tools.set(name, handler) }, {
    resolvePrinters: () => [{ config: { id: 'p', name: 'P', serialNumber: 'S', host: '', accessCode: '' }, mqtt: { requestStatus: async () => status } }],
  }, new PrintRecipes(join(dir, 'recipes')), undefined, () => undefined,
  () => ({ setAccessCode() {}, call: async (cmd, args) => { sent.push(args); return { ok: true, result: 0 }; } }));
  const preflight = (await tools.get('preflight_print')({ file })).content[0].text;
  const review = JSON.parse(preflight.match(/Review these print options: (\{.*\})/)[1]);
  assert.equal(review.ams_slot, 2);
  assert.equal(review.ams_mapping, undefined);
  assert.notEqual((await tools.get('print_file')({ file, ams_slot: 2, preview_id: review.preview_id })).isError, true);
  assert.equal(sent[0].slot, 2);
  assert.equal(sent[0].ams_mapping, undefined);
  assert.equal(sent[0].ams_mapping2, undefined);
  for (const [slot, id, local] of [[28, '32', 0], [45, '33', 8]]) {
    status.ams.ams = [{ id, info: id === '32' ? '240001006' : '240001007', tray: [{ id: String(local), tray_type: 'PLA', tray_color: '00AE42FF' }] }];
    const rackPreview = (await tools.get('preflight_print')({ file, ams_slot: slot })).content[0].text;
    const rackReview = JSON.parse(rackPreview.match(/Review these print options: (\{.*\})/)[1]);
    assert.equal(rackReview.ams_slot, slot);
    assert.notEqual((await tools.get('print_file')({ file, ams_slot: slot, preview_id: rackReview.preview_id })).isError, true);
    const payload = sent.at(-1);
    assert.deepEqual(JSON.parse(payload.ams_mapping), [slot]);
    assert.deepEqual(JSON.parse(payload.ams_mapping2), [{ ams_id: Number(id), slot_id: local }]);
  }
});

test('an external spool is sent as Bambu Studio does, next to an AMS tray', () => {
  const { ams_mapping, ams_mapping2 } = mappingArrays(resolveMapping({ 1: 3, 2: 255 }, [1, 2], 2), 2);
  assert.deepEqual(ams_mapping, [3, -1]);
  assert.deepEqual(ams_mapping2, [{ ams_id: 0, slot_id: 3 }, { ams_id: 255, slot_id: 0 }]);
  assert.deepEqual(mappingArrays(resolveMapping({ 1: 254 }, [1], 1), 1).ams_mapping2, [{ ams_id: 254, slot_id: 0 }]);
  for (const n of [16, 253, 256, -1]) assert.throws(() => resolveMapping({ 1: n }, [1], 1));
});

test('an external spool is checked against what the printer reports', async () => {
  const { assessFilament } = await import('../dist/print-preflight.js');
  const slice = { filament_type: 'PETG', filament_color: '#898989' };
  const status = { _ams_age_seconds: 0, vir_slot: [{ id: '254', tray_type: '', tray_color: '00000000' }, { id: '255', tray_type: 'PETG', tray_color: '898989FF' }] };
  assert.equal(assessFilament(slice, status, 255).mismatch, false);
  assert.equal(assessFilament({ ...slice, filament_type: 'PLA' }, status, 255).mismatch, true);
  assert.equal(assessFilament(slice, status).slot, undefined);
  assert.throws(() => assessFilament(slice, status, 254), /no filament/);
  assert.throws(() => assessFilament(slice, undefined, 255), /no filament/);
});
