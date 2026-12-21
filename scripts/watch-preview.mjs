// A separate, opt-in local viewer. No fleet connection or MQTT commands.
import { existsSync } from "node:fs";
import { loadConfig } from "../dist/config.js";
import { helperPath, previewPaths, previewTarget, watchFrames, watchTarget } from "../dist/camera-preview.js";
import { PreviewWatch, servePreview } from "../dist/preview-watch.js";

async function main(args) {
  const experimental = args.at(-1) === "--experimental";
  if (experimental) args.pop();
  const [id, fps = "2", ...extra] = args;
  if (!id || id.startsWith("--") || !["1", "2"].includes(fps) || extra.length) {
    console.error("Usage: npm run preview -- <printer-id> [1|2] [--experimental]");
    process.exitCode = 1;
    return;
  }
  const matches = loadConfig().printers.filter(p => p.id === id);
  const printer = matches[0];
  if (matches.length !== 1 || !watchTarget(printer, experimental)) {
    console.error(matches.length === 1 && watchTarget(printer, true)
      ? "Only the X2D has been tested. Add --experimental to try another model."
      : "Check your printer ID, serial, private IPv4 address and LAN access code.");
    process.exitCode = 1;
    return;
  }
  const paths = previewPaths();
  if (!paths || ![helperPath(), paths.plugin, paths.ca].every(path => existsSync(path))) {
    console.error("Check your preview helper, networking plugin and printer CA.");
    process.exitCode = 1;
    return;
  }
  if (!previewTarget(printer)) console.error("Experimental preview. This printer may not provide chamber photos.");
  const watch = new PreviewWatch(signal => watchFrames(printer, signal, experimental), Number(fps));
  const { url, close } = await servePreview(watch, printer.serialNumber);
  // Ctrl-C can arrive both from the terminal and via npm. Let cleanup finish.
  process.on("SIGINT", close);
  process.on("SIGTERM", close);
  console.log("Open on this computer only. Keep the link private. Ctrl-C to quit.\n" + url);
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.code === "EADDRINUSE"
    ? "Local port in use. If a viewer is already running, open its link in another tab."
    : "Could not start the local preview viewer.");
  process.exitCode = 1;
});
