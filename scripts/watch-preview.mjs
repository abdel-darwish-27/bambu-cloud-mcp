// A separate, opt-in local viewer. No fleet connection or MQTT commands.
import { existsSync } from "node:fs";
import { loadConfig } from "../dist/config.js";
import { helperPath, previewPaths, previewTarget, watchFrames } from "../dist/camera-preview.js";
import { PreviewWatch, servePreview } from "../dist/preview-watch.js";

async function main([id, fps = "2", ...extra]) {
  if (!id || !["1", "2"].includes(fps) || extra.length) {
    console.error("Usage: npm run preview -- <printer-id> [1|2]");
    process.exitCode = 1;
    return;
  }
  const matches = loadConfig().printers.filter(p => p.id === id);
  const paths = previewPaths();
  if (matches.length !== 1 || !previewTarget(matches[0]) || !paths ||
      ![helperPath(), paths.plugin, paths.ca].every(path => existsSync(path))) {
    console.error("Check your X2D printer ID, preview helper, networking plugin and printer CA.");
    process.exitCode = 1;
    return;
  }
  const watch = new PreviewWatch(signal => watchFrames(matches[0], signal), Number(fps));
  const { url, close } = await servePreview(watch, matches[0].serialNumber);
  // Ctrl-C can arrive both from the terminal and via npm. Let cleanup finish.
  process.on("SIGINT", close);
  process.on("SIGTERM", close);
  console.log("Open on this computer only. Keep the link private. Ctrl-C to quit.\n" + url);
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.code === "EADDRINUSE"
    ? "Local port in use. If a viewer is already running, open its link in another tab."
    : "Could not start the local X2D viewer.");
  process.exitCode = 1;
});
