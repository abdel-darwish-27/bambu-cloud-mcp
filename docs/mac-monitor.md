# Read-only monitoring on macOS

Run `npm ci --ignore-scripts` once in the checkout. Open the Device page in Bambu Studio and run
`node scripts/mac-monitor.mjs` for one JSON report or append `--watch` for successive reports.
Stop with Ctrl-C. If Studio has no single private IPv4 connection, supply `--host <IPv4>` (or pass
the printer's LAN IPv4 as the only positional argument). The monitor still needs Studio's saved
device selection and access code.

Options:
- `--host <IPv4>` — printer LAN address (otherwise taken from Studio's port-8883 connection)
- `--watch` — print each new full report until stopped
- `--reconnect` — on disconnect or timeout, retry with backoff (1–15 s) instead of exiting
- `--timeout <seconds>` — no-report timeout (default 30)
- `--config-dir <path>` / `--ca <path>` — override Studio's config folder / `printer.cer`
  (also `BAMBU_STUDIO_CONFIG` / `BAMBU_MQTT_CA`)
- `--changes-only` — with `--watch`, emit only when meaningful status changes (state, percent,
  layer, job, errors, trays, external spools); temperature/humidity/WiFi fluctuations are ignored
- `--interval <seconds>` — minimum time between emitted reports in `--watch` (the latest report is kept)
- `--out <path>` — append output lines to this file instead of stdout
- `--pretty` — indented JSON; `--text` — one short human-readable line
- `--raw` — verbatim `print` payload (local-only; includes job/printer fields; cannot be combined with `--text`)
- `--help` — usage

The monitor uses Studio's printer CA and matches the certificate common name against the selected
serial. It subscribes only to reports. It ignores retained packets and partial updates without
state and AMS, and without `--reconnect` exits on disconnect or the timeout with no full report.
Times are UTC receipt times. Slots are one-based within each AMS; `globalSlot` is the 0-based
AMS-wide slot (`tray_now` uses that numbering) and `loaded` marks the active tray. Unknown
remaining filament is null. The JSON includes job/file names, printer model/name/firmware, WiFi
signal, extruder/nozzle details, HMS codes with message text when the printer sends it, AMS drying
settings and external spools. Output is for local use only; do not share it and never share the
access code. The camera fields describe settings only.

Tested with an X2D and AMS 2 Pro in cloud mode on Apple Silicon after a print.
For live video use Device → Camera → Play in Studio.

## One camera frame

With Studio's camera tools already configured and ffmpeg on PATH, run
`python3 scripts/mac_camera.py frame.jpg` to create a private JPEG or use
`python3 scripts/mac_camera.py -` for a binary pipe. Choose a new file each time.
This uses Studio's existing camera session configuration and may use Bambu Cloud.
It requires a matching device entry in Studio's cameratools/url.txt. Never share that file.
It doesn't enable streaming, change the light, or fall back to an old recording.
The installed helper requires macOS shared memory access. Tested with the Studio
viewer stopped. The helper can stop working if the session expires.
