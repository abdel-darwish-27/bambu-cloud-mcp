import { test } from "node:test";
import assert from "node:assert/strict";
import { checkOverrides } from "../dist/tools/cloud.js";

test("allows keys already in the preset", () => {
  assert.equal(checkOverrides({ sparse_infill_density: "15%", wall_loops: "2" }, { sparse_infill_density: "25%" }), null);
});
test("rejects keys missing from the preset", () => {
  assert.match(checkOverrides({ wall_loops: "2" }, { machine_start_gcode: "G28" }), /machine_start_gcode/);
});
test("rejects machine/printer/gcode keys even if the preset has them", () => {
  assert.match(checkOverrides({ machine_start_gcode: "" }, { machine_start_gcode: "G28" }), /machine_start_gcode/);
  assert.match(checkOverrides({ printer_model: "" }, { printer_model: "x" }), /printer_model/);
  assert.match(checkOverrides({ filament_start_gcode: "" }, { filament_start_gcode: "x" }), /filament_start_gcode/);
});
test("rejects __proto__", () => {
  assert.match(checkOverrides({}, JSON.parse('{"__proto__":"x"}')), /__proto__/);
});
test("rejects script and path keys even if the preset has them", () => {
  const preset = { post_process: "", gcode_substitutions: "", filename_format: "" };
  for (const k of Object.keys(preset)) assert.match(checkOverrides(preset, { [k]: "x" }), new RegExp(k));
});
test("rejects constructor and mixed-case machine keys", () => {
  assert.match(checkOverrides({}, { constructor: "x" }), /constructor/);
  assert.match(checkOverrides({}, { Machine_start_gcode: "x" }), /Machine_start_gcode/);
});

test("multi-colour plate settings the slicer defaults are allowed even when the preset omits them", () => {
  assert.equal(checkOverrides({ wall_loops: "2" }, { wipe_tower_x: "212", wipe_tower_y: "150", first_layer_print_sequence: "1,2", brim_type: "outer_only" }), null);
  assert.match(checkOverrides({ wall_loops: "2" }, { wipe_tower_x: "212", post_process: "/bin/sh" }), /post_process/);
});
