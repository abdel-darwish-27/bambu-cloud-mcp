#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { FleetManager } from "./fleet-manager.js";
import { awaitStartup, waitForStartupBeforeTools } from "./startup.js";
import { ConfigReadError, loadConfig } from "./config.js";
import { registerManagementTools } from "./tools/management.js";
import { registerStatusTools } from "./tools/status.js";
import { registerPrintControlTools } from "./tools/print-control.js";
import { registerHardwareTools } from "./tools/hardware.js";
import { registerFileTools } from "./tools/files.js";
import { registerCameraTools } from "./tools/camera.js";
import { registerAmsTools } from "./tools/ams.js";
import { registerGcodeTools } from "./tools/gcode.js";
import { registerCloudTools } from "./tools/cloud.js";
import { registerPrintablesTools } from "./tools/printables.js";
import { connectProblem, validPrinters } from "./printer-entry.js";

const server = new McpServer({
  name: "bambu-cloud-mcp",
  version: "1.0.0",
});

const fleet = new FleetManager();

// Startup connections run in the background (main() only waits 8 s). A printer reached through
// Bambu Cloud can take 20-50 s on a cold agent, so a tool call that arrives before any printer is
// connected waits for startup (up to 60 s) instead of failing with "No printers connected".
let startup: Promise<void> | null = null;
waitForStartupBeforeTools(server, awaitStartup(() => fleet.getAllPrinters().length, () => startup));

// Register all tools
registerManagementTools(server, fleet);
registerStatusTools(server, fleet);
registerPrintControlTools(server, fleet);
registerHardwareTools(server, fleet);
registerFileTools(server, fleet);
registerCameraTools(server, fleet);
registerAmsTools(server, fleet);
registerGcodeTools(server, fleet);
registerCloudTools(server, fleet);
registerPrintablesTools(server);

// Connect to all configured printers on startup
async function connectConfiguredPrinters(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (!(err instanceof ConfigReadError)) throw err;
    console.error(`printers.json could not be read: ${err.message}; starting with no printers. Fix or move the file.`);
    return;
  }
  if (config.printers.length === 0) {
    console.error(
      "No printers configured. Use the add_printer tool to add one.",
    );
    return;
  }

  console.error(`Found ${config.printers.length} configured printer(s).`);

  const results = await Promise.allSettled(
    validPrinters(config.printers).map(async (printer) => {
      try {
        const refused = await connectProblem(printer.host);
        if (refused) throw new Error(refused);
        const via = await fleet.connectPrinter(printer);
        console.error(via === "lan"
          ? `Connected to ${printer.name} (${printer.id}).`
          : `${printer.name} (${printer.id}) is not reachable on the LAN; using Bambu Cloud through the agent (reconnect_printer when back on the LAN).`);
      } catch (err: any) {
        console.error(
          `Failed to connect to ${printer.name} (${printer.id}): ${err.message}`,
        );
      }
    }),
  );

  const connected = results.filter((r) => r.status === "fulfilled").length;
  console.error(
    `${connected}/${config.printers.length} printer(s) connected.`,
  );
}

async function main(): Promise<void> {
  // Give configured printers a few seconds to connect before serving, so the first tool call
  // doesn't fail with "No printers connected"; slow or offline printers keep connecting afterwards.
  const connecting = connectConfiguredPrinters().catch((err) => {
    console.error("Printer connection error:", err.message);
  });
  startup = connecting.finally(() => { startup = null; });
  await Promise.race([connecting, new Promise((r) => setTimeout(r, 8000))]);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Bambu Cloud MCP server running on stdio.");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
