import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readStl, bounds, bedCentre, multiPart3mf } from '../dist/multipart.js';
import { zipEntries, readZipEntry } from '../dist/zip.js';

const cube = (s, dx = 0) => {
  const v = (x, y, z) => `vertex ${x * s + dx} ${y * s} ${z * s}`;
  const f = [[0,0,0, 1,0,0, 1,1,0], [0,0,0, 1,1,0, 0,1,0]];
  return 'solid c\n' + f.map((t) => `facet normal 0 0 0\nouter loop\n${v(t[0],t[1],t[2])}\n${v(t[3],t[4],t[5])}\n${v(t[6],t[7],t[8])}\nendloop\nendfacet`).join('\n') + '\nendsolid c\n';
};

test('reads ASCII and binary STL', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mp-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'a.stl'), cube(10));
  assert.equal(readStl(join(dir, 'a.stl')).tri.length, 18);
  const b = Buffer.alloc(84 + 50); b.writeUInt32LE(1, 80);
  [1, 2, 3, 4, 5, 6, 7, 8, 9].forEach((n, i) => b.writeFloatLE(n, 84 + 12 + i * 4));
  writeFileSync(join(dir, 'b.stl'), b);
  assert.deepEqual([...readStl(join(dir, 'b.stl')).tri], [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('bed centre comes from printable_area', () => {
  assert.deepEqual(bedCentre({ printable_area: ['0x0', '256x0', '256x256', '0x256'] }), [128, 128]);
  assert.deepEqual(bedCentre({ printable_area: ['0x0', '350x0', '350x320', '0x320'] }), [175, 160]);
  assert.deepEqual(bedCentre({}), [128, 128]);
});

test('multi-part 3MF keeps parts in register, centres them and assigns filaments', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mp-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'a.stl'), cube(10)); writeFileSync(join(dir, 'b.stl'), cube(10, 20));
  const parts = [{ name: 'body', mesh: readStl(join(dir, 'a.stl')), filament: 1 }, { name: 'inlay', mesh: readStl(join(dir, 'b.stl')), filament: 2 }];
  assert.deepEqual(bounds(parts.map((p) => p.mesh)), { min: [0, 0, 0], max: [30, 10, 0] });
  const file = join(dir, 'out.3mf');
  writeFileSync(file, multiPart3mf(parts, [128, 128]));
  assert.deepEqual((await zipEntries(file)).sort(), ['3D/3dmodel.model', 'Metadata/model_settings.config', '[Content_Types].xml', '_rels/.rels']);
  const model = (await readZipEntry(file, '3D/3dmodel.model')).toString();
  // group spans x 0..30 -> centred at 128: 113..143, y 0..10 -> 123..133
  assert.match(model, /<vertex x="113\.00000" y="123\.00000" z="0\.00000"\/>/);
  assert.match(model, /<vertex x="143\.00000" y="133\.00000" z="0\.00000"\/>/);
  const settings = (await readZipEntry(file, 'Metadata/model_settings.config')).toString();
  assert.match(settings, /id="1".*value="body".*key="extruder" value="1"/);
  assert.match(settings, /id="2".*value="inlay".*key="extruder" value="2"/);
});

test('parts sharing an object name become volumes of one object, each on its own filament', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mp-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'a.stl'), cube(10)); writeFileSync(join(dir, 'b.stl'), cube(10, 20));
  const m = (f) => readStl(join(dir, f));
  const parts = [
    { name: 'base', mesh: m('a.stl'), filament: 1 },
    { name: 'lid', mesh: m('b.stl'), filament: 1, object: 'lid' },
    { name: 'letters_red', mesh: m('b.stl'), filament: 2, object: 'lid' },
    { name: 'letters_green', mesh: m('b.stl'), filament: 3, object: 'lid' },
  ];
  const file = join(dir, 'out.3mf');
  writeFileSync(file, multiPart3mf(parts, [128, 128]));
  const model = (await readZipEntry(file, '3D/3dmodel.model')).toString();
  const settings = (await readZipEntry(file, 'Metadata/model_settings.config')).toString();
  // base stays its own object; the lid object (id 6 = parts + group index 2) holds three mesh components
  assert.match(model, /<build><item objectid="1"\/><item objectid="6"\/><\/build>/);
  assert.match(model, /<object id="6" name="lid" type="model"><components><component objectid="2"\/><component objectid="3"\/><component objectid="4"\/><\/components><\/object>/);
  assert.equal((model.match(/<mesh>/g) || []).length, 4);
  assert.match(settings, /<object id="1"><metadata key="name" value="base"\/><metadata key="extruder" value="1"\/><\/object>/);
  assert.match(settings, /<object id="6">.*<part id="3" subtype="normal_part"><metadata key="name" value="letters_red"\/><metadata key="extruder" value="2"\/><\/part>.*<part id="4" subtype="normal_part"><metadata key="name" value="letters_green"\/><metadata key="extruder" value="3"\/><\/part><\/object>/);
});
