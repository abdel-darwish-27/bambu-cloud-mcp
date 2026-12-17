import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FleetManager } from "../fleet-manager.js";
import type { PrinterStatus } from "../types.js";
import { describeAlerts } from "../hms.js";
import { slotLabel } from "../print-preflight.js";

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

  lines.push(...formatFilaSwitchLines(status));

  return lines.join("\n");
}

const bits = (v: number, start: number, n: number) =>
  Math.floor(v / 2 ** start) % 2 ** n;

const EXTRUDER_NAMES: Record<number, string> = { 0: "right", 1: "left" };

/**
 * Lines for the Filament Track Switch (H2D / H2C accessory that lets any AMS
 * feed either extruder): which AMS units sit on input A and B, and what each
 * input is feeding now. Field layout follows Bambu Studio's
 * DevFilaSwitch.cpp (ParseFilaSwitchInfo) and the AMS parse in DevFilaSystem.cpp.
 */
export function formatFilaSwitchLines(status: PrinterStatus): string[] {
  const sw = status.device?.fila_switch;
  const aux = status.aux !== undefined ? parseInt(status.aux, 16) : NaN;
  if (!sw || Number.isNaN(aux) || !bits(aux, 29, 1)) return [];
  const inputs: Record<"A" | "B", string[]> = { A: [], B: [] };
  for (const unit of status.ams?.ams ?? []) {
    if (!unit.info) continue;
    const info = parseInt(unit.info, 16);
    if (Number.isNaN(info) || bits(info, 8, 4) !== 0xe) continue;
    const id = Number(unit.id);
    const name = id >= 128 ? `AMS HT ${id - 127}` : `AMS ${id + 1}`;
    inputs[bits(info, 24, 4) === 1 ? "A" : "B"].push(name);
  }
  // in[]/out[] are ordered input B, input A.
  const feeding = (i: number): string => {
    const v = sw.in?.[i];
    if (v === undefined || v < 0) return "";
    const ams = bits(v, 8, 8);
    const slot = bits(v, 0, 8);
    const from = ams >= 128 ? `AMS HT ${ams - 127}` : slotLabel(ams * 4 + slot);
    const ext = EXTRUDER_NAMES[sw.out?.[i] ?? -1];
    return `, feeding ${from}${ext ? ` to the ${ext} extruder` : ""}`;
  };
  const lines = ["\n**Filament Track Switch:**"];
  lines.push(`- Input A: ${inputs.A.join(", ") || "nothing connected"}${feeding(1)}`);
  lines.push(`- Input B: ${inputs.B.join(", ") || "nothing connected"}${feeding(0)}`);
  if (sw.stat === 1) lines.push("- Calibrating");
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
