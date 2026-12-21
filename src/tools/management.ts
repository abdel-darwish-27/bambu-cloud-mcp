import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FleetManager } from "../fleet-manager.js";
import {
  addPrinterToConfig,
  removePrinterFromConfig,
  loadConfig,
  ConfigReadError,
  getConfigPath,
} from "../config.js";
import type { PrinterConfig } from "../types.js";
import { connectProblem, reconnectProblem, addPrinterProblem, normalizePrinterHost } from "../printer-entry.js";
import { effectiveModel } from "../bed-inspection-models.js";

export const configError = (err: Error) => ({
  content: [{ type: "text" as const, text: `printers.json could not be read; nothing was changed. Fix or move the file. ${err.message}` }],
});

const PRINTER_ID_PARAM = z
  .string()
  .describe(
    "Printer ID to target, or 'all' for all printers. Omit if only one printer is configured.",
  );

export function registerManagementTools(
  server: McpServer,
  fleet: FleetManager,
): void {
  server.tool(
    "add_printer",
    "Add a Bambu Lab printer to the fleet. Saves config and connects via MQTT.",
    {
      id: z
        .string()
        .describe("Unique ID/alias for this printer (e.g. 'my-p1s', 'mini-1')"),
      name: z
        .string()
        .describe("Friendly display name (e.g. 'Workshop P1S')"),
      host: z.string().describe("Printer IP address (e.g. '192.168.1.100')"),
      access_code: z
        .string()
        .describe("8-character access code from printer LCD (WLAN settings)"),
      serial_number: z
        .string()
        .describe("Printer serial number from Settings > Device"),
      model: z
        .string()
        .optional()
        .describe(
          "Printer model (e.g. 'A1 Mini', 'P1S', 'X1C', 'H2D'). Optional but helps tailor features.",
        ),
      replace: z
        .boolean()
        .optional()
        .describe("Replace an existing printer with the same id"),
    },
    async ({ id, name, host, access_code, serial_number, model, replace }) => {
      const config: PrinterConfig = {
        id,
        name,
        host: normalizePrinterHost(host),
        accessCode: access_code,
        serialNumber: serial_number,
        model,
      };

      const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
      // one read: a file that can't be read changes nothing, and the id check uses the same snapshot
      let saved;
      try {
        saved = loadConfig();
      } catch (err) {
        if (err instanceof ConfigReadError) return configError(err);
        throw err;
      }
      const problem = await addPrinterProblem(
        { ...config, host, replace },
        saved.printers.map((p) => p?.id),
      );
      if (problem) return text(problem);

      try {
        const refused = await connectProblem(config.host);
        if (refused) throw new Error(refused);
        const via = await fleet.connectPrinter(config);
        addPrinterToConfig(config);
        return {
          content: [
            {
              type: "text" as const,
              text: via === "lan"
                ? `Printer '${name}' (${id}) added and connected successfully at ${config.host}.`
                : `Printer '${name}' (${id}) added. ${config.host} is not reachable on the LAN, so status goes through Bambu Cloud; run reconnect_printer when you are back on the printer's network.`,
            },
          ],
        };
      } catch (err: any) {
        // Save config even if connection fails — user can retry later
        try {
          addPrinterToConfig(config);
        } catch (e) {
          if (e instanceof ConfigReadError) return configError(e);
          throw e;
        }
        return {
          content: [
            {
              type: "text" as const,
              text: `Printer '${name}' (${id}) saved but NOT verified: connection failed: ${err.message}. It will retry on next server restart.`,
            },
          ],
        };
      }
    },
  );

  server.tool(
    "remove_printer",
    "Remove a printer from the fleet. Disconnects MQTT and removes from config.",
    {
      id: z.string().describe("ID of the printer to remove"),
    },
    async ({ id }) => {
      let removed: boolean;
      try {
        removed = removePrinterFromConfig(id);
      } catch (err) {
        if (err instanceof ConfigReadError) return configError(err);
        throw err;
      }
      fleet.disconnectPrinter(id);
      if (removed) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Printer '${id}' removed and disconnected.`,
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: `Printer '${id}' not found in config.`,
          },
        ],
      };
    },
  );

  server.tool(
    "reconnect_printer",
    "Reconnect a printer (or all printers) by re-reading config and re-establishing MQTT connections.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for all printers"),
    },
    async ({ printer }) => {
      let config;
      try {
        config = loadConfig();
      } catch (err) {
        if (err instanceof ConfigReadError) return configError(err);
        throw err;
      }
      const targets = printer && printer !== "all"
        ? config.printers.filter((p) => p?.id === printer)
        : config.printers;

      if (targets.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: printer
                ? `Printer '${printer}' not found in config.`
                : "No printers configured.",
            },
          ],
        };
      }

      const results = await Promise.allSettled(
        targets.map(async (p) => {
          const bad = reconnectProblem(p);
          if (bad) throw new Error(bad);
          const refused = await connectProblem(p.host);
          if (refused) throw new Error(refused);
          const via = await fleet.connectPrinter(p);
          return via === "lan" ? `[${p.name}] Reconnected successfully.` : `[${p.name}] LAN unreachable; using Bambu Cloud.`;
        }),
      );

      const text = results
        .map((r, i) =>
          r.status === "fulfilled"
            ? r.value
            : `[${targets[i]?.name ?? targets[i]?.id}] Failed: ${(r as PromiseRejectedResult).reason?.message || r.reason}`,
        )
        .join("\n");

      return { content: [{ type: "text" as const, text }] };
    },
  );

  server.tool(
    "list_printers",
    "List all configured printers with their connection status.",
    {},
    async () => {
      let config;
      try {
        config = loadConfig();
      } catch (err) {
        if (err instanceof ConfigReadError) return configError(err);
        throw err;
      }
      if (config.printers.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: `No printers configured. Use add_printer to add one.\nConfig file: ${getConfigPath()}`,
            },
          ],
        };
      }

      const lines = ["# Configured Printers\n"];
      for (const p of config.printers) {
        if (!p || typeof p !== "object") continue; // a malformed entry: reconnect_printer names it
        const conn = fleet.getPrinter(p.id);
        const status = conn?.mqtt.isConnected() ? "Connected" : conn?.mqtt.viaCloud ? "LAN unreachable (Bambu Cloud; reconnect_printer when back on the LAN)" : "Disconnected";
        lines.push(`## ${p.name} (\`${p.id}\`)`);
        lines.push(`- **Host:** ${p.host}`);
        lines.push(`- **Serial:** ${p.serialNumber}`);
        const guessed = p.model ? undefined : effectiveModel(p);
        lines.push(`- **Model:** ${p.model || (guessed ? `${guessed} (from the serial number)` : "Unknown")}`);
        lines.push(`- **Status:** ${status}`);
        lines.push("");
      }

      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    },
  );
}
