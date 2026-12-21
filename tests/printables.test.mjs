import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { formatBytes, parseModelId, pickDownloadFiles, registerPrintablesTools, stripHtml } from '../dist/tools/printables.js';

// ---------------- pure helpers

test('parseModelId reads a bare id and the id out of a model link', () => {
  assert.equal(parseModelId('1574911'), '1574911');
  assert.equal(parseModelId('https://www.printables.com/model/1574911-oura-gen-4-ring-down-sizer'), '1574911');
  assert.equal(parseModelId('https://www.printables.com/model/1574911'), '1574911');
  assert.equal(parseModelId(' 42 '), '42');
  for (const bad of ['', 'not-a-model', 'https://www.printables.com/model/oura-ring', 'abc123']) {
    assert.equal(parseModelId(bad), null, bad);
  }
});

test('formatBytes renders B, KB and MB', () => {
  assert.equal(formatBytes(95284), '93 KB');
  assert.equal(formatBytes(486865), '475 KB');
  assert.equal(formatBytes(1048576), '1.0 MB');
  assert.equal(formatBytes(500), '500 B');
  assert.equal(formatBytes(NaN), '?');
});

test('stripHtml drops tags, decodes entities and collapses whitespace', () => {
  assert.equal(stripHtml('<p>Hello <b>world</b>.</p><p>Next.</p>'), 'Hello world. Next.');
  assert.equal(stripHtml('PETG, &nbsp;.2mm height &amp; finish.'), 'PETG, .2mm height & finish.');
});

test('pickDownloadFiles selects STL and 3MF/STEP by default, any type with explicit ids', () => {
  const model = {
    stls: [{ id: 1, name: 'a.stl' }, { id: 2, name: 'b.stl' }],
    slas: [{ id: 3, name: 'c.sla' }],
    otherFiles: [{ id: 4, name: 'd.3mf' }, { id: 5, name: 'e.step' }, { id: 6, name: 'readme.zip' }],
  };
  assert.deepEqual(pickDownloadFiles(model, []), [
    { id: '1', name: 'a.stl', fileType: 'stl' },
    { id: '2', name: 'b.stl', fileType: 'stl' },
    { id: '4', name: 'd.3mf', fileType: 'other' },
    { id: '5', name: 'e.step', fileType: 'other' },
  ]);
  // explicit ids pick any type, including a SLA and a zip, and ignore unknown ids
  assert.deepEqual(pickDownloadFiles(model, ['3', '6', '99']), [
    { id: '3', name: 'c.sla', fileType: 'sla' },
    { id: '6', name: 'readme.zip', fileType: 'other' },
  ]);
  assert.deepEqual(pickDownloadFiles(undefined, []), []);
});

// ---------------- tools over an in-memory MCP transport with a mocked HTTP layer

const SEARCH_BODY = {
  data: { searchPrints2: { totalCount: 1, items: [{
    id: '1574911', name: 'Oura Gen 4 Ring Down-Sizer', slug: 'oura-gen-4-ring-down-sizer', nsfw: false,
    likesCount: 4, downloadCount: 36, makesCount: 0, datePublished: '2026-02-02',
    license: { name: 'Creative Commons - Attribution', abbreviation: 'CC-BY' },
    user: { publicUsername: 'mporter410', handle: '_77865' },
    image: { filePath: 'media/x/img.jpg' },
  }] } },
};

const MODEL_BODY = {
  data: { print: {
    id: '1574911', name: 'Oura Gen 4 Ring Down-Sizer', slug: 'oura-gen-4-ring-down-sizer',
    summary: 'Oura Gen 4 Ring down-sizer.', description: '<p>A clip.</p>', nsfw: false,
    ratingAvg: '0', ratingCount: 0, likesCount: 4, downloadCount: 36, makesCount: 0, commentCount: 0,
    printDuration: 1800, numPieces: 1, weight: 3, datePublished: '2026-02-02',
    license: { id: '1', name: 'Creative Commons - Attribution', abbreviation: 'CC-BY' },
    user: { publicUsername: 'mporter410', handle: '_77865' },
    category: { path: [{ name: 'Fashion', nameEn: 'Fashion' }] },
    tags: [{ name: 'oura' }, { name: 'ringsizer' }],
    image: { filePath: 'media/x/cover.jpg' }, images: [{ filePath: 'media/x/pic2.jpg' }],
    stls: [{ id: '6671075', name: 'Oura Gen 4 Ring Sizer.stl', fileSize: 95284 }],
    slas: [], otherFiles: [],
  } },
};

const IMG = { type: 'image', mimeType: 'image/jpeg', data: 'YWJj' };

function tools(t, graphql, fetchFn = async () => ({ status: 200, body: Buffer.from('stl-bytes') }), image = async () => IMG) {
  const server = new McpServer({ name: 'fixture', version: '1' });
  const client = new Client({ name: 'client', version: '1' });
  registerPrintablesTools(server, { graphql, fetch: fetchFn, image });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  return Promise.all([server.connect(b), client.connect(a)]).then(() => (name, args) => client.callTool({ name, arguments: args }));
}

test('printables_search formats results and attaches cover images', async t => {
  const seen = [];
  const call = await tools(t, async (q, v) => { seen.push([q, v]); return { status: 200, json: SEARCH_BODY }; });
  const r = await call('printables_search', { query: 'oura ring sizer', limit: 3, sort: 'popular' });
  assert.match(r.content[0].text, /1 results for "oura ring sizer"/);
  assert.match(r.content[0].text, /Oura Gen 4 Ring Down-Sizer \(id 1574911\) by mporter410/);
  assert.match(r.content[0].text, /CC-BY/);
  assert.match(r.content[0].text, /model\/1574911/);
  assert.deepEqual(r.content[1], IMG);
  assert.equal(seen[0][1].query, 'oura ring sizer');
  assert.equal(seen[0][1].limit, 3);
  assert.equal(seen[0][1].ordering, 'popular');
});

test('printables_search skips NSFW results and omits images when asked', async t => {
  const body = { data: { searchPrints2: { totalCount: 2, items: [
    { ...SEARCH_BODY.data.searchPrints2.items[0], id: '1', name: 'safe' },
    { ...SEARCH_BODY.data.searchPrints2.items[0], id: '2', name: 'adult', nsfw: true },
  ] } } };
  let images = 0;
  const call = await tools(t, async () => ({ status: 200, json: body }), undefined, async () => { images++; return IMG; });
  const r = await call('printables_search', { query: 'x', images: false });
  assert.match(r.content[0].text, /safe/);
  assert.doesNotMatch(r.content[0].text, /adult/);
  assert.equal(r.content.length, 1);
  assert.equal(images, 0);
});

test('printables_model shows license, tags, files and pictures, and parses a link id', async t => {
  const call = await tools(t, async (q, v) => ({ status: 200, json: MODEL_BODY }));
  const r = await call('printables_model', { id: 'https://www.printables.com/model/1574911-oura-gen-4-ring-down-sizer' });
  const t0 = r.content[0].text;
  assert.match(t0, /License: Creative Commons .*\(CC-BY\)/);
  assert.match(t0, /Tags: oura, ringsizer/);
  assert.match(t0, /A clip\./);
  assert.match(t0, /Oura Gen 4 Ring Sizer\.stl \(93 KB, id 6671075, STL\)/);
  assert.match(t0, /~30 min, 3 g, 1 pieces/);
  assert.equal(r.content.length, 3); // text + 2 pictures (cover + one extra)
  assert.deepEqual(r.content[1], IMG);
});

test('printables_download reports the Turnstile block honestly and writes nothing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-dl-'));
  process.env.BAMBU_WORK_DIR = dir; // out_dir must sit under the work folder
  t.after(() => { delete process.env.BAMBU_WORK_DIR; fs.rmSync(dir, { recursive: true, force: true }); });
  let links = 0;
  const call = await tools(t, async (q) => {
    if (q.includes('getDownloadLink')) {
      links++;
      return { status: 200, json: { data: { getDownloadLink: { ok: false, errors: [{ field: 'non_field_error', messages: ['turnstile_verification_failed'] }] } } } };
    }
    return { status: 200, json: MODEL_BODY };
  });
  const r = await call('printables_download', { id: '1574911', out_dir: dir });
  assert.match(r.content[0].text, /Turnstile/);
  assert.match(r.content[0].text, /model\/1574911/);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(links, 1);
});

test('printables_download downloads each selected file when a link is returned', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-dl-'));
  process.env.BAMBU_WORK_DIR = dir; // out_dir must sit under the work folder
  t.after(() => { delete process.env.BAMBU_WORK_DIR; fs.rmSync(dir, { recursive: true, force: true }); });
  const fetched = [];
  const call = await tools(t, async (q) => {
    if (q.includes('getDownloadLink')) {
      return { status: 200, json: { data: { getDownloadLink: { ok: true, output: { link: 'https://files.printables.com/f', ttl: 3600 } } } } };
    }
    return { status: 200, json: MODEL_BODY };
  }, async (url) => { fetched.push(url); return { status: 200, body: Buffer.from('solid-mesh') }; });
  const r = await call('printables_download', { id: '1574911', file_ids: ['6671075'], out_dir: dir });
  assert.match(r.content[0].text, /Downloaded to/);
  assert.match(r.content[0].text, /Oura Gen 4 Ring Sizer\.stl \(10 B\)/);
  assert.equal(fetched.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'Oura Gen 4 Ring Sizer.stl'), 'utf8'), 'solid-mesh');
});

test('printables_download skips server-supplied names with no allowed extension', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-dl-'));
  process.env.BAMBU_WORK_DIR = dir;
  t.after(() => { delete process.env.BAMBU_WORK_DIR; fs.rmSync(dir, { recursive: true, force: true }); });
  let links = 0;
  const call = await tools(t, async (q) => {
    if (q.includes('getDownloadLink')) links++;
    return { status: 200, json: { data: { print: { stls: [{ id: '9', name: '.bashrc' }] } } } };
  });
  const r = await call('printables_download', { id: '1574911', file_ids: ['9'], out_dir: dir });
  assert.match(r.content[0].text, /skipped/);
  assert.equal(links, 0);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('printables_download rejects an out_dir outside the work folder', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-dl-'));
  process.env.BAMBU_WORK_DIR = dir;
  t.after(() => { delete process.env.BAMBU_WORK_DIR; fs.rmSync(dir, { recursive: true, force: true }); });
  const call = await tools(t, async () => ({ status: 200, json: MODEL_BODY }));
  const r = await call('printables_download', { id: '1574911', out_dir: '/tmp/elsewhere' });
  assert.match(r.content[0].text, /out_dir must be under/);
});

test('printables_download falls back to <fileId><ext> when the name is unsafe', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-dl-'));
  process.env.BAMBU_WORK_DIR = dir;
  t.after(() => { delete process.env.BAMBU_WORK_DIR; fs.rmSync(dir, { recursive: true, force: true }); });
  const call = await tools(t, async (q) => {
    if (q.includes('getDownloadLink')) return { status: 200, json: { data: { getDownloadLink: { ok: true, output: { link: 'https://files.printables.com/f' } } } } };
    return { status: 200, json: { data: { print: { stls: [{ id: '9', name: 'Benchy: v2.stl' }] } } } };
  }, async () => ({ status: 200, body: Buffer.from('solid') }));
  const r = await call('printables_download', { id: '1574911', file_ids: ['9'], out_dir: dir });
  assert.match(r.content[0].text, /9\.stl/);
  assert.deepEqual(fs.readdirSync(dir), ['9.stl']);
});

test('printables_download skips a file whose name and id are both unsafe', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-dl-'));
  process.env.BAMBU_WORK_DIR = dir;
  t.after(() => { delete process.env.BAMBU_WORK_DIR; fs.rmSync(dir, { recursive: true, force: true }); });
  let links = 0;
  const call = await tools(t, async (q) => {
    if (q.includes('getDownloadLink')) links++;
    return { status: 200, json: { data: { print: { stls: [{ id: '../x', name: 'a:b.stl' }] } } } };
  });
  const r = await call('printables_download', { id: '1574911', file_ids: ['../x'], out_dir: dir });
  assert.match(r.content[0].text, /skipped/);
  assert.equal(links, 0);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(fs.existsSync(path.join(dir, '..', 'x.stl')), false);
});
