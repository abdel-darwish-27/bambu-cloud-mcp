import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { whichOnPath } from '../dist/studio.js';

// [key, request line exactly as JSON.stringify builds it, what the agent reads];
// "inner:<key>" reads from the first nested object (the send command's printer message), "inner:" is that object's text
const CASES = [
  ["plate", '{"id":1,"cmd":"print","name":"plate","slot":3,"plate":2}', "2"],
  ["plate", JSON.stringify({id:1,cmd:"print",name:'x"plate',slot:3,plate:2}), "2"],
  ["level", '{"name":"level","slot":0,"level":true}', "true"],
  ["bed", '{"name":"bed","bed":"textured_plate"}', "textured_plate"],
  ["slot", JSON.stringify({ams_mapping: JSON.stringify({slot:9}), slot: 4}), "4"],
  ["name", JSON.stringify({name:"立方体🙂"}), "立方体🙂"],
  ["missing", '{"a":1}', "<none>"],
  ["inner:command", '{"print":{"sequence_id":"3","command":"pause"}}', "pause"],
  ["inner:command", JSON.stringify({print:{command:"gcode_line",param:JSON.stringify({command:"evil"})}}), "gcode_line"],
  ["inner:", "", ""],
  ["inner:", "no brace", ""],
  ["inner:", '{"a":1}', ""],
];

// builds tests/fixtures/jstr_harness.cpp against the agent's own agent/json_fields.h
test('agent reads only top-level keys of a request line', async (t) => {
  const cxx = whichOnPath("c++") ?? whichOnPath("g++") ?? whichOnPath("clang++");
  if (!cxx) return t.skip("no C++ compiler");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jstr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, process.platform === 'win32' ? 'jstr.exe' : 'jstr');
  execFileSync(cxx, ['-std=c++17', '-o', bin, fileURLToPath(new URL('./fixtures/jstr_harness.cpp', import.meta.url))]);
  const input = CASES.map(([k, j]) => `${k}\t${j}\n`).join('');
  const out = execFileSync(bin, { input, encoding: 'utf8' }).split(/\r?\n/);
  for (const [i, [k, j, want]] of CASES.entries()) await t.test(`${k} in ${j}`, () => assert.equal(out[i], want));
});
