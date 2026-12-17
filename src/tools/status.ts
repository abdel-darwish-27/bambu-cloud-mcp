import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FleetManager } from "../fleet-manager.js";
import type { PrinterStatus } from "../types.js";
import { describeAlerts } from "../hms.js";

function formatGcodeState(state: string): string {
  const states: Record<string, string> = {
    IDLE: "Idle",
    PREPARE: "Preparing",
    RUNNING: "Running",
    PAUSE: "Paused",
    FINISH: "Finished",
    FAILED: "Failed",
  };
  return states[state] || state;
}

function formatPrintStage(stage: number | string): string {
  const stages: Record<string, string> = {
    "-1": "Idle",
    "0": "Printing",
    "1": "Auto bed leveling",
    "2": "Heatbed preheating",
    "3": "Sweeping XY mech mode",
    "4": "Changing filament",
    "5": "M400 pause",
    "6": "Paused due to filament runout",
    "7": "Heating hotend",
    "8": "Calibrating extrusion",
    "9": "Scanning bed surface",
    "10": "Inspecting first layer",
    "11": "Identifying build plate type",
    "12": "Calibrating micro lidar",
    "13": "Homing toolhead",
    "14": "Cleaning nozzle tip",
    "15": "Checking extruder temperature",
    "16": "Paused by user",
    "17": "Pause - front cover falling",
    "18": "Calibrating micro lidar",
    "19": "Calibrating extrusion flow",
    "20": "Paused - nozzle temp malfunction",
    "21": "Paused - heat bed temp malfunction",
  };
  return stages[String(stage)] || `Unknown stage: ${stage}`;
}

function formatStatusMarkdown(
  name: string,
  status: PrinterStatus,
  alerts: string[] = [],
): string {
  if (!status || Object.keys(status).length === 0) {
    return `## ${name}\nNo status data available. Printer may be offline or not yet reporting.`;
  }

  const lines = [`## ${name}\n`];

  const gcodeState = status.gcode_state || "UNKNOWN";
  lines.push(`**Status:** ${formatGcodeState(gcodeState)}`);
  if (alerts.length) {
    lines.push("**Printer alerts:**");
    for (const a of alerts) lines.push(`- ${a}`);
  }

  if (gcodeState === "RUNNING" || gcodeState === "PAUSE") {
    const percent = status.mc_percent ?? 0;
    lines.push(`**Progress:** ${percent}%`);

    const remaining = status.mc_remaining_time ?? 0;
    if (remaining > 0) {
      const hours = Math.floor(remaining / 60);
      const mins = remaining % 60;
      lines.push(`**Time Remaining:** ${hours}h ${mins}m`);
    }

    if (status.subtask_name) {
      lines.push(`**File:** ${status.subtask_name}`);
    }

    if (status.stg_cur !== undefined) {
      lines.push(`**Stage:** ${formatPrintStage(status.stg_cur)}`);
    }

    if (
      status.layer_num !== undefined &&
      status.total_layer_num !== undefined
    ) {
      lines.push(`**Layer:** ${status.layer_num}/${status.total_layer_num}`);
    }
  }

  lines.push("\n**Temperatures:**");
  const nozzle = status.nozzle_temper;
  const nozzleTarget = status.nozzle_target_temper;
  lines.push(
    `- Nozzle: ${nozzle ?? "N/A"}°C (Target: ${nozzleTarget ?? "N/A"}°C)`,
  );
  const bed = status.bed_temper;
  const bedTarget = status.bed_target_temper;
  lines.push(
    `- Bed: ${bed ?? "N/A"}°C (Target: ${bedTarget ?? "N/A"}°C)`,
  );
  if (status.chamber_temper !== undefined) {
    lines.push(`- Chamber: ${status.chamber_temper}°C`);
  }

  const spdLvl = status.spd_lvl;
  if (spdLvl !== undefined) {
    const speedNames: Record<number, string> = {
      1: "Silent",
      2: "Standard",
      3: "Sport",
      4: "Ludicrous",
    };
    lines.push(`**Speed:** ${speedNames[spdLvl] || `Level ${spdLvl}`}`);
  }

  if (status.wifi_signal) {
    lines.push(`**WiFi Signal:** ${status.wifi_signal}`);
  }

  if (status.lights_report?.length) {
    const lights = status.lights_report
      .map((l: any) => `${l.node}: ${l.mode}`)
      .join(", ");
    lines.push(`**Lights:** ${lights}`);
  }

  if (status.ams?.ams?.length) {
    lines.push("\n**AMS:**");
    for (const unit of status.ams.ams) {
      if (unit.tray) {
        for (const tray of unit.tray) {
          const color = tray.tray_color
            ? `#${tray.tray_color}`
            : "unknown";
          lines.push(
            `- Tray ${tray.id}: ${tray.tray_type || "empty"} (${color})`,
          );
        }
      }
    }
  }

  lines.push(...formatNozzleLines(status));

  return lines.join("\n");
}

/** Rack slots report nozzle ids from 16 up (16 = slot 1). */
const RACK_BASE_ID = 16;

/** Extruder 0 is the main (right) one, 1 the deputy (left), as in Bambu Studio. */
const EXTRUDER_NAMES: Record<number, string> = { 0: "Right", 1: "Left" };

const NOZZLE_FLOW: Record<string, string> = {
  S: "standard flow", A: "standard flow", X: "standard flow",
  H: "high flow", E: "high flow", B: "high flow",
};
const NOZZLE_MATERIAL: Record<string, string> = {
  "00": "stainless steel", "01": "hardened steel", "05": "tungsten carbide",
};

/**
 * Decode a nozzle type code such as "HS01" the way Bambu Studio does
 * (DevNozzleSystem s_parse_nozzle_type): character 1 is the flow type,
 * characters 2-3 the material. Unknown parts fall back to the raw code.
 */
export function describeNozzleType(type: string): string {
  const flow = NOZZLE_FLOW[type[1]];
  const material = NOZZLE_MATERIAL[type.slice(2, 4)];
  return flow && material ? `${material}, ${flow}` : type;
}

/**
 * Lines for printers that report their hotends in device.nozzle.info
 * (H2D, H2C): the mounted nozzle on each extruder and, on a printer with a
 * hotend rack, every rack slot, including empty ones.
 */
export function formatNozzleLines(status: PrinterStatus): string[] {
  const nozzles = status.device?.nozzle?.info;
  if (!nozzles?.length) return [];
  const describe = (n: (typeof nozzles)[number]): string => {
    let size = n.diameter !== undefined ? `${n.diameter} mm` : "unknown size";
    if (n.type) size += ` ${describeNozzleType(n.type)}`;
    const parts = [size];
    if (n.p_t) parts.push(`${Math.round(n.p_t / 3600)} h printed`);
    if (n.fila_id) {
      const color =
        n.color_m && !n.color_m.endsWith("00")
          ? ` #${n.color_m.slice(0, 6)}`
          : "";
      parts.push(`last filament ${n.fila_id}${color}`);
    }
    return parts.join(", ");
  };
  const lines = ["\n**Nozzles:**"];
  const byId = new Map(nozzles.map((n) => [n.id, n]));
  const mounted = nozzles
    .filter((n) => n.id < RACK_BASE_ID)
    .sort((a, b) => a.id - b.id);
  for (const n of mounted) {
    const name = EXTRUDER_NAMES[n.id] ? `${EXTRUDER_NAMES[n.id]} extruder` : `Extruder ${n.id}`;
    lines.push(`- ${name}: ${describe(n)}`);
  }
  const rackIds = nozzles
    .map((n) => n.id)
    .filter((id) => id >= RACK_BASE_ID);
  if (rackIds.length) {
    const last = Math.max(...rackIds);
    for (let id = RACK_BASE_ID; id <= last; id++) {
      const n = byId.get(id);
      const slot = id - RACK_BASE_ID + 1;
      lines.push(`- Rack ${slot}: ${n ? describe(n) : "empty"}`);
    }
  }
  return lines;
}

export function registerStatusTools(
  server: McpServer,
  fleet: FleetManager,
): void {
  server.tool(
    "get_status",
    "Get current status of a printer (or all printers): progress, stage, temperatures, speed, AMS, lights, and any printer alerts (HMS codes and print errors) in Bambu's own wording, e.g. a dirty Micro Lidar lens or a failed Z homing.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
      detailed: z
        .boolean()
        .optional()
        .describe(
          "Request full status push from printer (slower but fresh data). Default: false (use cached).",
        ),
      format: z
        .enum(["markdown", "json"])
        .optional()
        .describe("Output format. Default: markdown"),
    },
    async ({ printer, detailed, format }) => {
      const printers = fleet.resolvePrinters(printer);

      const results = await Promise.allSettled(
        printers.map(async (conn) => {
          // fall back to a fresh push when nothing has been cached yet (e.g. right after start-up)
          const cached: any = conn.mqtt.getCachedStatus();
          const status = detailed || !cached?.gcode_state
            ? await conn.mqtt.requestStatus()
            : cached;

          if (format === "json") {
            const label =
              printers.length > 1
                ? `${conn.config.name || conn.config.id}: `
                : "";
            const alerts = await describeAlerts(status).catch(() => []);
            return `${label}${JSON.stringify(alerts.length ? { ...status, alerts } : status, null, 2)}`;
          }

          const alerts = await describeAlerts(status).catch(() => []);
          return formatStatusMarkdown(
            conn.config.name || conn.config.id,
            status,
            alerts,
          );
        }),
      );

      const text = results
        .map((r, i) =>
          r.status === "fulfilled"
            ? r.value
            : `## ${printers[i].config.name || printers[i].config.id}\nError: ${(r as PromiseRejectedResult).reason?.message || r.reason}`,
        )
        .join("\n\n---\n\n");

      return { content: [{ type: "text" as const, text }] };
    },
  );

  server.tool(
    "get_version",
    "Get firmware and module version information from a printer.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
    },
    async ({ printer }) => {
      return fleet.executeOnPrinters(printer, async (conn) => {
        const version = await conn.mqtt.getVersion();
        return JSON.stringify(version, null, 2);
      });
    },
  );
}
