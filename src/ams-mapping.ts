import { z } from "zod";

/** One filament a sliced plate uses. `id` is the 1-based project filament number shown in Bambu Studio. */
export interface PlateFilament {
  id: number;
  type?: string;
  color?: string;
  used_g?: number | null;
}

/** External spools as Bambu Studio numbers them: 255 feeds the right (main) extruder, 254 the left (deputy) one. */
export const EXTERNAL = [254, 255];
/** AMS HT units hold one spool each. Bambu Studio numbers that tray by the unit id, from 128 (HT1) up. */
export const isHtTray = (tray: number) => tray >= 128 && tray <= 135;
/** Project filament number ("2") -> AMS tray index (0 = A1, 4 = B1 ... 15 = D4), or an external spool (254, 255). */
export const amsMappingInput = z.record(z.string().regex(/^[1-9]\d{0,2}$/),
  z.number().int().min(0).max(255).refine((n) => n <= 15 || isHtTray(n) || EXTERNAL.includes(n), "Use 0-15 for AMS trays, 128-135 for AMS HT units, 254 or 255 for an external spool"));
export type AmsMappingInput = z.infer<typeof amsMappingInput>;
export type AmsMapping = Map<number, number>;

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
  const ams_mapping2 = trays.map((tray) => EXTERNAL.includes(tray) || isHtTray(tray) ? { ams_id: tray, slot_id: 0 } :
    tray < 0 ? { ams_id: 255, slot_id: 255 } : { ams_id: Math.floor(tray / 4), slot_id: tray % 4 });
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
