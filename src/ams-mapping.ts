import { z } from "zod";
import { hexDigit } from "./print-route.js";

/** One filament a sliced plate uses. `id` is the 1-based project filament number shown in Bambu Studio. */
export interface PlateFilament {
  id: number;
  type?: string;
  color?: string;
  used_g?: number | null;
}

/** External spools as Bambu Studio numbers them: 255 feeds the right (main) extruder, 254 the left (deputy) one. */
export const EXTERNAL = [254, 255];
export const ZMULTI_A_TYPE = 6;
export const ZMULTI_B_TYPE = 7;
export const ZMULTI_A_AMS_ID = 32;
export const ZMULTI_B_AMS_ID = 33;
export const ZMULTI_A_SLOT_OFFSET = 28;
export const ZMULTI_B_SLOT_OFFSET = 37;
export const ZMULTI_SLOT_COUNT = 9;

/** Bambu Studio DevMapping.cpp: rack trays occupy 28–45, separate from four-slot AMS trays 0–15. */
export function isAmsTraySlot(slot: number): boolean {
  return Number.isInteger(slot) && ((slot >= 0 && slot <= 15) ||
    (slot >= ZMULTI_A_SLOT_OFFSET && slot < ZMULTI_B_SLOT_OFFSET + ZMULTI_SLOT_COUNT));
}

export const amsTrayInput = z.number().int().refine(isAmsTraySlot, "Use 0-15 or 28-45 for AMS trays");
/** Project filament number ("2") -> AMS tray index or external spool (254, 255). */
export const amsMappingInput = z.record(z.string().regex(/^[1-9]\d{0,2}$/),
  z.number().int().refine((slot) => isAmsTraySlot(slot) || EXTERNAL.includes(slot), "Use 0-15 or 28-45 for AMS trays, 254 or 255 for an external spool"));
export type AmsMappingInput = z.infer<typeof amsMappingInput>;
export type AmsMapping = Map<number, number>;

/** Bambu Studio DevMapping.cpp and DevAms::GetTrayId: global tray -> unit and local tray. */
export function trayToAmsCoord(tray: number): { ams_id: number; slot_id: number } {
  if (EXTERNAL.includes(tray)) return { ams_id: tray, slot_id: 0 };
  if (!isAmsTraySlot(tray)) throw new RangeError(`Invalid AMS tray slot: ${tray}`);
  if (tray >= ZMULTI_B_SLOT_OFFSET) return { ams_id: ZMULTI_B_AMS_ID, slot_id: tray - ZMULTI_B_SLOT_OFFSET };
  if (tray >= ZMULTI_A_SLOT_OFFSET) return { ams_id: ZMULTI_A_AMS_ID, slot_id: tray - ZMULTI_A_SLOT_OFFSET };
  return { ams_id: Math.floor(tray / 4), slot_id: tray % 4 };
}

/** Bambu Studio DevFilaSystem.cpp ParseAmsInfo: type is the low hex digit of info. */
export function unitAmsType(unit: { id?: string; info?: string }): number | undefined {
  if (unit.info !== undefined) return hexDigit(unit.info, 0);
  if (unit.id === String(ZMULTI_A_AMS_ID)) return ZMULTI_A_TYPE;
  if (unit.id === String(ZMULTI_B_AMS_ID)) return ZMULTI_B_TYPE;
  return undefined;
}

export function unitTraySlot(unit: { id?: string; info?: string }, trayId: string | number): number | undefined {
  if (unit.id === undefined || !/^\d+$/.test(unit.id) || typeof trayId === "string" && !/^\d+$/.test(trayId)) return undefined;
  const id = Number(unit.id);
  const tray = typeof trayId === "number" ? trayId : Number(trayId);
  if (!Number.isInteger(tray)) return undefined;
  const type = unitAmsType(unit);
  if (type === ZMULTI_A_TYPE && tray >= 0 && tray < ZMULTI_SLOT_COUNT) return ZMULTI_A_SLOT_OFFSET + tray;
  if (type === ZMULTI_B_TYPE && tray >= 0 && tray < ZMULTI_SLOT_COUNT) return ZMULTI_B_SLOT_OFFSET + tray;
  if (id >= 0 && id <= 3 && tray >= 0 && tray <= 3) return id * 4 + tray;
  return undefined;
}

const list = (ids: number[]) => ids.join(", ");

/** Check a requested mapping against the filaments the plate actually uses: each needs a tray, nothing else may have one. */
export function resolveMapping(input: AmsMappingInput, used: number[], count: number): AmsMapping {
  const mapping: AmsMapping = new Map(Object.entries(amsMappingInput.parse(input)).map(([k, v]) => [Number(k), v]));
  if (!used.length) throw new Error("The slice does not list which filaments this plate uses, so trays cannot be mapped. Re-slice it in Bambu Studio.");
  const outside = [...mapping.keys()].filter((id) => id > count);
  if (outside.length) throw new Error(`The project has ${count} filament(s); there is no filament ${list(outside)}.`);
  const unused = [...mapping.keys()].filter((id) => !used.includes(id)).sort((a, b) => a - b);
  if (unused.length) throw new Error(`This plate does not use filament ${list(unused)}. It uses ${list(used)}; map only those.`);
  const missing = used.filter((id) => !mapping.has(id));
  if (missing.length) throw new Error(`Choose a tray for filament ${list(missing)} too. This plate uses ${list(used)}.`);
  return new Map([...mapping].sort(([a], [b]) => a - b));
}

/**
 * The arrays Bambu Studio sends with a print: one entry per project filament (not per used filament),
 * -1 and ams_id/slot_id 255 for the ones this plate does not use. An external spool is -1 in the first array too,
 * with ams_id 254/255 and slot_id 0 in the second (SelectMachine.cpp, get_ams_mapping_result).
 */
export function mappingArrays(mapping: AmsMapping, count: number) {
  const trays = Array.from({ length: count }, (_, i) => mapping.get(i + 1) ?? -1);
  const ams_mapping = trays.map((tray) => EXTERNAL.includes(tray) ? -1 : tray);
  const ams_mapping2 = trays.map((tray) => tray < 0 ? { ams_id: 255, slot_id: 255 } : trayToAmsCoord(tray));
  return { ams_mapping, ams_mapping2 };
}

/** Canonical form, for the preview binding and the review text: {"2":9,"5":3}. */
export function mappingObject(mapping: AmsMapping): Record<string, number> {
  return Object.fromEntries([...mapping].sort(([a], [b]) => a - b).map(([k, v]) => [String(k), v]));
}

/** What print_file compares with the preview: the legacy single tray, or the whole mapping. */
export function selectionKey(ams_slot: number | undefined, mapping: AmsMapping | undefined): string {
  return mapping ? `map:${JSON.stringify(mappingObject(mapping))}` : `slot:${ams_slot ?? 0}`;
}
