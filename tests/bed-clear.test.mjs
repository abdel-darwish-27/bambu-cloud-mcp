import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerCloudTools } from '../dist/tools/cloud.js';
import { inspectionProfile } from '../dist/bed-inspection-models.js';
import { plateCheckState, setBedMoveRetryMs } from '../dist/tools/cloud.js';

async function withTool(t, capture, mqtt, prefix = '00W', agent) {
  const server = new McpServer({ name: 'fixture', version: '1.0.0' });
  const client = new Client({ name: 'fixture-client', version: '1.0.0' });
  const config = { id: 'fixture-x1', host: '192.168.1.100', serialNumber: prefix + '0'.repeat(12), model: 'X1' };
  registerCloudTools(server, { resolvePrinters: id => id === 'fixture-x1' ? [{ config, mqtt }] : [] }, {}, capture, () => agent);
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(b);
  await client.connect(a);
  return client;
}

test('bed preflight publishes a read-only tool and returns image evidence, not clearance', async t => {
  const image = { type: 'image', mimeType: 'image/jpeg', data: '/9j/2Q==' };
  const client = await withTool(t, async config => { assert.equal(config.id, 'fixture-x1'); return image; });
  assert.equal((await client.listTools()).tools.find(x => x.name === 'check_bed_clear').annotations.readOnlyHint, true);
  const r = await client.callTool({ name: 'check_bed_clear', arguments: { printer: 'fixture-x1' } });
  assert.deepEqual(r.structuredContent, { bed_clearance: 'unknown', evidence: 'live_frame', plate: 'unknown', printer_plate_check: 'unknown' });
  assert.deepEqual(r.content[1], image);
  assert.match(r.content[0].text, /not authorization to print/);
});

for (const capture of [async () => null, async () => { throw new Error('private decoder details'); }]) {
  test(`missing or failed stream returns unknown, without old frames or decoder details (${capture.toString()})`, async t => {
    const client = await withTool(t, capture);
    const r = await client.callTool({ name: 'check_bed_clear', arguments: { printer: 'fixture-x1' } });
    assert.deepEqual(r.structuredContent, { bed_clearance: 'unknown', evidence: 'unavailable', plate: 'unknown', printer_plate_check: 'unknown' });
    assert.equal(r.content.length, 1);
    assert.match(r.content[0].text, /Ask for physical confirmation/);
    assert.doesNotMatch(r.content[0].text, /private decoder details/);
  });
}

test('an unresolved printer never reaches the capture operation', async t => {
  let calls = 0;
  const client = await withTool(t, async () => { calls++; return null; });
  const r = await client.callTool({ name: 'check_bed_clear', arguments: { printer: 'other' } });
  assert.equal(r.isError, true);
  assert.equal(calls, 0);
});

test('real MCP capture uses configured executable and discards output on failure', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bambu-camera-test-'));
  // The configured executable is node itself, so this runs on Windows too (no #! there). It gets the output path
  // as its script argument; NODE_OPTIONS preloads the fixture, which does the capture and exits before that.
  const exe = join(dir, 'live-adapter.cjs');
  const vars = ['BAMBU_STUDIO_CAMERA_CAPTURE', 'BAMBU_STUDIO_CAMERA_PRINTER', 'NODE_OPTIONS'];
  const previous = vars.map(k => process.env[k]);
  t.after(async () => {
    vars.forEach((k, i) => previous[i] === undefined ? delete process.env[k] : process.env[k] = previous[i]);
    await rm(dir, { recursive: true, force: true });
  });
  const jpeg = Buffer.concat([Buffer.from('ffd8', 'hex'), Buffer.alloc(128), Buffer.from('ffd9', 'hex')]);
  const script = `if (process.env.BAMBU_CAMERA_HOST !== '192.168.1.100' || process.env.BAMBU_CAMERA_EXPECTED_SERIAL !== '00W' + '0'.repeat(12)) process.exit(2);\nrequire('node:fs').writeFileSync(process.argv[1],Buffer.from('${jpeg.toString('hex')}','hex'));\nprocess.exit(0);`;
  await writeFile(exe, script);
  process.env.BAMBU_STUDIO_CAMERA_CAPTURE = process.execPath;
  process.env.NODE_OPTIONS = `--require ${JSON.stringify(exe)}`;
  process.env.BAMBU_STUDIO_CAMERA_PRINTER = 'fixture-x1';
  const client = await withTool(t);
  const call = () => client.callTool({ name: 'check_bed_clear', arguments: { printer: 'fixture-x1' } });
  const r = await call();
  assert.equal(r.structuredContent.evidence, 'live_frame');
  assert.equal(r.structuredContent.frame_source, 'your capture command');
  assert.equal(r.content[1].data, jpeg.toString('base64'));
  await writeFile(exe, script.replace('process.exit(0)', 'process.exit(1)'));
  const failed = await call();
  assert.deepEqual(failed.structuredContent, { bed_clearance: 'unknown', evidence: 'unavailable', plate: 'unknown', printer_plate_check: 'unknown' });
  assert.equal(failed.content.length, 1);
  // capture errors never leak into the result
  await writeFile(exe, `console.error("private detail"); process.exit(1);`);
  const retry = await call();
  assert.equal(retry.structuredContent.evidence, 'unavailable');
  assert.doesNotMatch(retry.content[0].text, /private/);
});

test('supervised inspection homes natively, verifies fresh telemetry, and only lowers the bed', async t => {
  const image = {type:'image',mimeType:'image/jpeg',data:'/9j/2Q=='};
  let captures = 0, homes = 0, seq = [], homeReply = {result:'success'}, sent = [], printerReply = {result:'SUCCESS',err_code:0}, dropNext = true;
  const agent = { call: async (cmd, args) => {
    if (cmd === 'user_id') return {ok:true,user_id:'1'};
    if (cmd === 'status') return {ok:true};
    if (cmd === 'send') { sent.push(JSON.parse(args.json).print); if (dropNext) { dropNext = false; return {ok:false,send_rc:-2}; } return {ok:true,send_rc:0,reply:{print:printerReply}}; }
    throw new Error('unexpected ' + cmd);
  }};
  const mqtt = {
    supportsMqttHoming: () => true,
    homeAxes: async () => { homes++; return homeReply; },
    requestInspectionStatus: async () => ({ _cached_at: new Date().toISOString(), gcode_state:'FINISH', print_error:0,
      nozzle_target_temper:0, bed_target_temper:0, home_flag: 8, ...seq.shift() }),
  };
  const client = await withTool(t, async () => { captures++; return image; }, mqtt, '00W', agent);
  const call = (args = {}) => client.callTool({name:'home_and_inspect_bed',arguments:{printer:'fixture-x1',operator_confirmed_safe_to_home:true,...args}});
  assert.ok((await client.callTool({name:'home_and_inspect_bed',arguments:{printer:'fixture-x1',operator_confirmed_safe_to_home:false}})).isError);
  assert.ok((await call({lower_bed_mm: 61})).isError);
  assert.ok((await call({lower_bed_mm: -5})).isError);
  seq = [{gcode_state:'RUNNING'}];
  assert.equal((await call()).structuredContent.home, 'not_requested');
  seq = [{bed_target_temper:60}];
  assert.equal((await call()).structuredContent.home, 'not_requested');
  assert.equal(homes, 0); assert.equal(sent.length, 0);

  // already homed, no lowering: no motion at all
  seq = [{home_flag:15}];
  const still = await call({lower_bed_mm: 0});
  assert.deepEqual(still.structuredContent, {home:'already_homed',bed:'not_moved',bed_clearance:'unknown',evidence:'live_frame'});
  assert.equal(homes, 0); assert.equal(sent.length, 0);

  // unhomed: home, Z confirmed only from fresh telemetry, then lower the bed (Z+ only, soft limits on)
  seq = [{}, {}, {home_flag:11}, {home_flag:15}, {home_flag:15}];
  const done = await call({lower_bed_mm: 25});
  assert.deepEqual(done.structuredContent, {home:'verified',bed:'lowered',bed_clearance:'unknown',evidence:'live_frame'});
  assert.equal(homes, 1);
  assert.equal(sent.length, 2);  // first publish refused with -2 (nothing sent), retried once
  assert.equal(sent[1].param, sent[0].param);
  assert.equal(sent[0].command, 'gcode_line');
  assert.match(sent[0].param, /M211 X1 Y1 Z1/);
  assert.match(sent[0].param, /G91 \nG1 Z25\.0 F900/);
  assert.doesNotMatch(sent[0].param, /G1 Z-|G28|G90\n/);

  // printer does not acknowledge the move: unverified, then latched
  seq = [{home_flag:15}, {home_flag:15}];
  printerReply = {result:'FAILED',err_code:84033544};
  const refused = await call();
  assert.equal(refused.structuredContent.bed, 'unverified');
  assert.equal((await call()).structuredContent.home, 'blocked');
  assert.equal(homes, 1);
  assert.equal(captures, 2);
});

test('home command not accepted is unverified and latches', async t => {
  let homes = 0;
  const mqtt = { supportsMqttHoming: () => true, homeAxes: async () => { homes++; return {result:'failed'}; },
    requestInspectionStatus: async () => ({ _cached_at: new Date().toISOString(), gcode_state:'IDLE', print_error:0,
      nozzle_target_temper:0, bed_target_temper:0, home_flag: 0 }) };
  const client = await withTool(t, async () => null, mqtt, '00W', { call: async () => ({}) });
  const call = () => client.callTool({name:'home_and_inspect_bed',arguments:{printer:'fixture-x1',operator_confirmed_safe_to_home:true}});
  assert.equal((await call()).structuredContent.home, 'unverified');
  assert.equal((await call()).structuredContent.home, 'blocked');
  assert.equal(homes, 1);
});

test('no MQTT homing support or unvalidated model means no motion', async t => {
  let homes = 0;
  const mqtt = { supportsMqttHoming: () => false, homeAxes: async () => { homes++; } , requestInspectionStatus: async () => ({ _cached_at: new Date().toISOString(), gcode_state:'IDLE', print_error:0, nozzle_target_temper:0, bed_target_temper:0, home_flag: 0 }) };
  const a = await withTool(t, async () => null, mqtt, '00W', { call: async () => ({}) });
  assert.equal((await a.callTool({name:'home_and_inspect_bed',arguments:{printer:'fixture-x1',operator_confirmed_safe_to_home:true}})).structuredContent.home, 'not_requested');
  const b = await withTool(t, async () => null, { ...mqtt, supportsMqttHoming: () => true }, '030', { call: async () => ({}) });
  assert.equal((await b.callTool({name:'home_and_inspect_bed',arguments:{printer:'fixture-x1',operator_confirmed_safe_to_home:true}})).structuredContent.home, 'not_requested');
  assert.equal(homes, 0);
});

test('all published model profiles select their physical axis without implying motion support', () => {
  const groups = {bed_slinger: ['030','039','26A'], core_xy: ['00M','00W','03W','01S','01P','22E','331','094','239','093','31B','20P','32X']};
  const ids = new Set();
  for (const [architecture, prefixes] of Object.entries(groups)) for (const prefix of prefixes) {
    const p = inspectionProfile(prefix + '0'.repeat(12));
    assert.equal(p.architecture, architecture);
    assert.equal(p.inspection_axis_candidate, architecture === 'bed_slinger' ? 'Y' : 'Z');
    assert.equal(p.supervised_home_candidate, prefix === '00W');
    ids.add(p.model_id);
  }
  assert.equal(ids.size, 16);
  for (const serial of [undefined, '00W', '35F'+'0'.repeat(12), 'ZZZ'+'0'.repeat(12)]) {
    assert.equal(inspectionProfile(serial).architecture, 'unknown');
    assert.equal(inspectionProfile(serial).inspection_axis_candidate, null);
  }
});

test('an 18-character H3C serial resolves its profile, but invalid lengths do not', () => {
  assert.deepEqual(inspectionProfile('32X' + '0'.repeat(15)), {
    model_id: 'N10', model: 'H3C', architecture: 'core_xy',
    inspection_axis_candidate: 'Z', supervised_home_candidate: false,
  });
  for (const length of [14, 16, 17, 19]) {
    assert.deepEqual(inspectionProfile('32X' + '0'.repeat(length - 3)), {
      model_id: null, model: null, architecture: 'unknown',
      inspection_axis_candidate: null, supervised_home_candidate: false,
    });
  }
});

test('bed-slingers, other CoreXY and unknown models expose capability/read-only tools, never homing', async t => {
  for (const [prefix, axis] of [['039','Y'], ['01P','Z'], ['20P','Z'], ['ZZZ',null]]) {
    let telemetryCalls = 0;
    const image = {type:'image',mimeType:'image/jpeg',data:'/9j/2Q=='};
    const client = await withTool(t, async () => image, {requestInspectionStatus: async () => { telemetryCalls++; }}, prefix);
    const call = (name, args = {}) => client.callTool({name,arguments:{printer:'fixture-x1', ...args}});
    const caps = (await call('bed_inspection_capabilities')).structuredContent;
    assert.equal(caps.inspection_axis_candidate, axis);
    assert.equal(caps.supervised_home, 'unsupported');
    assert.ok(['native','external_adapter','lan_liveview_only'].includes(caps.camera_source));
    assert.equal((await call('home_and_inspect_bed',{operator_confirmed_safe_to_home:true})).structuredContent.home, 'not_requested');
    assert.equal(telemetryCalls, 0);
    assert.equal((await call('check_bed_clear')).structuredContent.evidence, 'live_frame');
  }
});

test('view_height_mm steps the bed up at most 50 mm per call and needs a first step of 150 or more', async t => {
  const moves = [];
  const mqtt = { supportsMqttHoming: () => true, homeAxes: async () => ({ result: 'success' }),
    requestInspectionStatus: async () => ({ _cached_at: new Date().toISOString(), gcode_state: 'FINISH', print_error: 0,
      nozzle_target_temper: 0, bed_target_temper: 0, home_flag: 7 }) };
  const agent = { call: async (cmd, a) => { if (cmd === 'send') moves.push(JSON.parse(a.json).print.param.match(/G1 Z([\d.]+)/)[1]);
    return { user_id: '1', send_rc: 0, reply: { print: { result: 'SUCCESS' } } }; } };
  const client = await withTool(t, async () => null, mqtt, '00W', agent);
  const go = h => client.callTool({ name: 'home_and_inspect_bed', arguments: { printer: 'fixture-x1', operator_confirmed_safe_to_home: true, view_height_mm: h } });
  assert.match((await go(60)).content[0].text, /at least 150 mm/);
  await go(150); await go(100);
  assert.match((await go(40)).content[0].text, /at least 50 mm/);
  await go(60);
  assert.deepEqual(moves, ['150.0', '100.0', '60.0']);
});

test('build-plate check state comes from xcam and is unknown when not reported', () => {
  assert.equal(plateCheckState({ xcam: { buildplate_marker_detector: true } }), 'on');
  assert.equal(plateCheckState({ xcam: { buildplate_marker_detector: false } }), 'off');
  assert.equal(plateCheckState({}), 'unknown');
  assert.equal(plateCheckState(undefined), 'unknown');
});

test('a bed move restarts the cloud agent when its printer channel stays down', async t => {
  setBedMoveRetryMs(1, 150000);
  t.after(() => setBedMoveRetryMs(5000));
  const image = {type:'image',mimeType:'image/jpeg',data:'/9j/2Q=='};
  let stops = 0, sends = 0;
  // a broken channel keeps answering -2 until the agent process is replaced
  const agent = {
    stop() { stops++; },
    call: async (cmd) => {
      if (cmd === 'user_id') return {ok:true,user_id:'1'};
      if (cmd === 'status') return {ok:true};
      if (cmd === 'send') { sends++; return stops ? {ok:true,send_rc:0,reply:{print:{result:'SUCCESS'}}} : {ok:false,send_rc:-2}; }
      throw new Error('unexpected ' + cmd);
    },
  };
  const mqtt = {
    supportsMqttHoming: () => true,
    homeAxes: async () => ({result:'success'}),
    requestInspectionStatus: async () => ({ _cached_at: new Date().toISOString(), gcode_state:'FINISH', print_error:0,
      nozzle_target_temper:0, bed_target_temper:0, home_flag: 15 }),
  };
  const client = await withTool(t, async () => image, mqtt, '00W', agent);
  const r = await client.callTool({name:'home_and_inspect_bed',arguments:{printer:'fixture-x1',operator_confirmed_safe_to_home:true,view_height_mm:150}});
  assert.equal(r.structuredContent.bed, 'at_view_height');
  assert.equal(stops, 1);
  assert.equal(sends, 3);
});

test('empty-plate references: save one, then check_bed_clear compares the live frame with it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'plate-ref-'));
  process.env.BAMBU_PLATE_REF_DIR = dir;
  t.after(async () => { delete process.env.BAMBU_PLATE_REF_DIR; await rm(dir, { recursive: true, force: true }); });
  // a real JPEG so the comparison script can read it
  const { execFileSync } = await import('node:child_process');
  const { pythonBin } = await import('../dist/python.js');
  const jpg = join(dir, 'frame.jpg');
  try {
    execFileSync(pythonBin(), ['-c', `from PIL import Image, ImageDraw\nim=Image.new('RGB',(1168,720),(30,30,30))\nImageDraw.Draw(im).rectangle([0,0,1168,380],fill=(190,190,190))\nim.save(${JSON.stringify(jpg)})`], { stdio: 'pipe' });
  } catch { t.skip('needs Python with Pillow'); return; }
  const { readFile } = await import('node:fs/promises');
  const image = { type: 'image', mimeType: 'image/jpeg', data: (await readFile(jpg)).toString('base64') };
  const mqtt = { requestStatus: async () => ({}) };
  const client = await withTool(t, async () => image, mqtt);
  const check = (args = {}) => client.callTool({ name: 'check_bed_clear', arguments: { printer: 'fixture-x1', ...args } });

  const none = await check({ view_height_mm: 60 });
  assert.equal(none.structuredContent.reference_check.reference, 'none');
  assert.match(none.content[0].text, /save_plate_reference/);
  assert.ok((await client.callTool({ name: 'save_plate_reference', arguments: { printer: 'fixture-x1', confirmed_empty: true } })).isError);
  const saved = await client.callTool({ name: 'save_plate_reference', arguments: { printer: 'fixture-x1', confirmed_empty: true, view_height_mm: 60 } });
  assert.deepEqual(saved.structuredContent, { saved: true, view_height_mm: 60, references: 1 });

  const same = await check({ view_height_mm: 60 });
  assert.equal(same.structuredContent.reference_check.reference, 'compared');
  assert.equal(same.structuredContent.reference_check.changed_blocks, 0);
  assert.equal(same.structuredContent.bed_clearance, 'unknown');
  assert.equal(same.content.filter(c => c.type === 'image').length, 2);
  // no height known: no comparison at all
  assert.equal((await check()).structuredContent.reference_check, undefined);
});

test('watch_print reports progress and shows the previous frame of the same job', async t => {
  let n = 0;
  const frame = () => ({ type: 'image', mimeType: 'image/jpeg', data: Buffer.from(`frame${++n}`).toString('base64') });
  let status = { gcode_state: 'RUNNING', subtask_name: 'box', mc_percent: 30, layer_num: 2, total_layer_num: 60, mc_remaining_time: 75 };
  const mqtt = { requestStatus: async () => status };
  const client = await withTool(t, async () => frame(), mqtt);
  const watch = () => client.callTool({ name: 'watch_print', arguments: { printer: 'fixture-x1' } });
  const first = await watch();
  assert.equal(first.structuredContent.layer, 2);
  assert.equal(first.structuredContent.remaining_min, 75);
  assert.equal(first.structuredContent.previous_frame, 'none');
  assert.match(first.content[0].text, /box: running, 30%, layer 2\/60, 75 min left/);
  assert.match(first.content[0].text, /First layers/);
  const second = await watch();
  assert.equal(second.structuredContent.previous_frame, 'attached');
  const images = second.content.filter(c => c.type === 'image').map(c => Buffer.from(c.data, 'base64').toString());
  assert.deepEqual(images, ['frame2', 'frame1']);
  status = { ...status, subtask_name: 'another job' };
  assert.equal((await watch()).structuredContent.previous_frame, 'none');
});
