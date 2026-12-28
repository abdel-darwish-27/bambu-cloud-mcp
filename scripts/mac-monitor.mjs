// Read-only, passive MQTT monitor for the printer selected in Bambu Studio (macOS, local use).
import { readFileSync, openSync, writeSync, closeSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { isIPv4 } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import mqtt from 'mqtt'

export class MonitorError extends Error {}

export const USAGE = `Usage: node scripts/mac-monitor.mjs [options] [PRINTER_IPV4]

Read-only monitor: subscribes to the selected printer's reports over local MQTT/TLS.
Prints one JSON line per full report (or a short text line with --text).

Options:
  --host <IPv4>        Printer LAN IPv4 (default: from Bambu Studio's connection, or PRINTER_IPV4)
  --watch              Keep printing reports until stopped (Ctrl-C)
  --reconnect          On disconnect/timeout, retry with backoff instead of exiting
  --timeout <seconds>  Time without a full report before timeout (default: 30)
  --config-dir <path>  Bambu Studio config folder (default: ~/Library/Application Support/BambuStudio,
                       or BAMBU_STUDIO_CONFIG)
  --ca <path>          Printer CA certificate (default: BambuStudio.app/Contents/Resources/cert/printer.cer,
                       or BAMBU_MQTT_CA)
  --changes-only       With --watch, emit only when meaningful status changes (state, percent,
                       layer, job, errors, trays, external spools); temperatures are ignored
  --interval <seconds> Minimum time between emitted reports in --watch (latest report is kept)
  --out <path>         Append output lines to this file instead of stdout
  --pretty             Indent JSON output
  --text               One short human-readable line per report (cannot be used with --raw)
  --raw                Print the verbatim 'print' payload (local only; includes private fields)
  --help               Show this help

Environment: BAMBU_STUDIO_CONFIG, BAMBU_MQTT_CA. Nothing is sent to the printer (reports only).`

export function hmsCode(attr, code) {
  const h = (Number(attr) >>> 0).toString(16).toUpperCase().padStart(8, '0') +
            (Number(code) >>> 0).toString(16).toUpperCase().padStart(8, '0')
  return `${h.slice(0, 4)}_${h.slice(4, 8)}_${h.slice(8, 12)}_${h.slice(12, 16)}`
}

function globalSlot(unitId, trayId) {
  const id = Number(unitId)
  return id >= 128 ? id : id * 4 + Number(trayId)
}

/** Compact status summary. Local-only tool: includes job/printer fields, never credentials. */
export function summary(p) {
  const camera = p.ipcam
  const trayNow = p.ams?.tray_now
  const activeTray = trayNow !== undefined && trayNow !== '' && Number.isFinite(Number(trayNow)) ? Number(trayNow) : null
  const extruders = p.device?.extruder?.info?.map(({ id, temp }) => ({
    id, currentC: temp & 65535, targetC: temp >>> 16
  })) ?? null
  const nozzles = p.device?.nozzle?.info?.map(({ id, diameter, type }) => ({
    id, type: type ?? null, diameterMm: typeof diameter === 'number' ? diameter : null
  })) ?? null
  const hms = Array.isArray(p.hms) ? p.hms : []
  const external = Array.isArray(p.vir_slot)
    ? p.vir_slot.filter(s => s.tray_type).map(s => ({
        id: s.id, material: s.tray_type, brand: s.tray_sub_brands ?? null, rgba: s.tray_color
      }))
    : null
  return {
    version: 1,
    jobName: p.subtask_name ?? null,
    gcodeFile: p.gcode_file ?? null,
    state: p.gcode_state,
    percent: p.mc_percent,
    minutesLeft: p.mc_remaining_time,
    layer: p.layer_num,
    layers: p.total_layer_num,
    bedC: p.bed_temper,
    chamberC: p.chamber_temper ?? null,
    deviceName: p.device?.name ?? null,
    model: p.device?.model ?? p.model ?? null,
    firmware: p.device?.sw_ver ?? p.sw_ver ?? null,
    wifiSignal: p.wifi_signal ?? null,
    extruders,
    nozzles,
    errors: hms.map(h => ({
      attr: h.attr, code: h.code, hex: hmsCode(h.attr, h.code), msg: typeof h.msg === 'string' ? h.msg : null
    })),
    printError: p.print_error,
    camera: camera && {
      resolution: camera.resolution, recordingSetting: camera.ipcam_record,
      timelapse: camera.timelapse ?? null, sdCard: p.sdcard,
      rtspConfigured: /^rtsps?:\/\//i.test(camera.rtsp_url ?? '')
    },
    activeTray,
    ams: p.ams?.ams?.map(a => ({
      id: a.id, tempC: a.temp, humidityPercent: a.humidity_raw,
      dryTime: a.dry_time ?? null, drySetting: a.dry_setting ?? null,
      trays: a.tray?.map(t => {
        const gs = globalSlot(a.id, t.id)
        return {
          slot: Number(t.id) + 1, globalSlot: gs, loaded: activeTray !== null && gs === activeTray,
          material: t.tray_type, brand: t.tray_sub_brands ?? null, rgba: t.tray_color,
          remainingPercent: t.remain >= 0 ? t.remain : null
        }
      })
    })),
    externalSpools: external
  }
}

/** Fields used by --changes-only. Temperatures, humidity and WiFi are excluded as noise. */
export function changeKey(r) {
  return JSON.stringify([
    r.state, r.percent, r.minutesLeft, r.layer, r.layers, r.jobName, r.printError,
    r.errors?.map(e => e.hex ?? `${e.attr}:${e.code}`) ?? null,
    r.activeTray ?? null,
    r.ams?.map(a => a.trays?.map(t => [t.globalSlot, t.material, t.remainingPercent, t.loaded]) ?? null) ?? null,
    r.externalSpools?.map(s => [s.id, s.material, s.brand]) ?? null
  ])
}

/** One-line human summary of a record produced by this script. */
export function formatText(r) {
  const parts = []
  parts.push(`${r.received} ${r.state ?? '?'} ${r.percent ?? '?'}%${r.minutesLeft != null ? ` (~${r.minutesLeft} min left)` : ''}`)
  if (r.layers != null) parts.push(`layer ${r.layer ?? '?'}/${r.layers}`)
  if (r.jobName) parts.push(`job "${r.jobName}"`)
  if (r.bedC != null) parts.push(`bed ${r.bedC}°C`)
  if (r.extruders?.length) parts.push(r.extruders.map(e => `E${e.id} ${e.currentC}/${e.targetC}°C`).join(' '))
  for (const a of r.ams ?? []) {
    const trays = (a.trays ?? []).map(t =>
      `${t.slot}:${t.material ?? '?'}${t.remainingPercent == null ? '' : ` ${t.remainingPercent}%`}${t.loaded ? '*' : ''}`).join(', ')
    parts.push(`AMS${a.id} ${a.tempC ?? '?'}°C ${a.humidityPercent ?? '?'}% [${trays}]`)
  }
  if (r.errors?.length) parts.push(`errors:${r.errors.length}`)
  return parts.join(' | ')
}

/** Parse command-line options; throws MonitorError with a user-facing message. */
export function parseArgs(argv) {
  const o = {
    host: undefined, positional: [],
    configDir: process.env.BAMBU_STUDIO_CONFIG || join(homedir(), 'Library/Application Support/BambuStudio'),
    ca: process.env.BAMBU_MQTT_CA || '/Applications/BambuStudio.app/Contents/Resources/cert/printer.cer',
    timeoutSec: 30, pretty: false, text: false, raw: false, watch: false, reconnect: false, help: false,
    changesOnly: false, intervalSec: 0, out: undefined
  }
  const takesValue = new Set(['--host', '--config-dir', '--ca', '--timeout', '--interval', '--out'])
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i], val
    if (a.startsWith('--') && a.includes('=')) { const j = a.indexOf('='); val = a.slice(j + 1); a = a.slice(0, j) }
    if (a === '--help' || a === '-h') { o.help = true; continue }
    if (a === '--watch') { o.watch = true; continue }
    if (a === '--reconnect') { o.reconnect = true; continue }
    if (a === '--pretty') { o.pretty = true; continue }
    if (a === '--text') { o.text = true; continue }
    if (a === '--raw') { o.raw = true; continue }
    if (a === '--changes-only') { o.changesOnly = true; continue }
    if (takesValue.has(a)) {
      if (val === undefined) { val = argv[++i]; if (val === undefined) throw new MonitorError(`Option ${a} needs a value.`) }
      if (a === '--host') o.host = val
      else if (a === '--config-dir') o.configDir = val
      else if (a === '--ca') o.ca = val
      else if (a === '--timeout') {
        const n = Number(val)
        if (!Number.isFinite(n) || n <= 0) throw new MonitorError('--timeout needs a positive number of seconds.')
        o.timeoutSec = n
      }
      else if (a === '--interval') {
        const n = Number(val)
        if (!Number.isFinite(n) || n <= 0) throw new MonitorError('--interval needs a positive number of seconds.')
        o.intervalSec = n
      }
      else if (a === '--out') o.out = val
      continue
    }
    if (a.startsWith('-')) throw new MonitorError(`Unknown option ${a}. Use --help.`)
    o.positional.push(a)
  }
  if (o.text && o.raw) throw new MonitorError('Use --text or --raw, not both.')
  if (o.changesOnly && o.raw) throw new MonitorError('--changes-only cannot be used with --raw.')
  if (o.host !== undefined && !isIPv4(o.host)) throw new MonitorError('--host needs an IPv4 address.')
  const bad = o.positional.find(a => !isIPv4(a))
  if (bad !== undefined) throw new MonitorError(`Unexpected argument: ${bad}. Use --help.`)
  if (o.positional.length > 1) throw new MonitorError('Pass at most one printer IPv4 address.')
  if (!o.host && o.positional.length === 1) o.host = o.positional[0]
  return o
}

export function parseLsofHosts(output) {
  return [...new Set([...output.matchAll(/->((?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)[\d.]+):8883/g)].map(m => m[1]))]
}

function discoverHosts() {
  try {
    const out = execFileSync('/usr/sbin/lsof',
      ['-nP', '-a', '-iTCP:8883', '-sTCP:ESTABLISHED', '-Fn'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    return parseLsofHosts(out)
  } catch { return [] }
}

function loadConfig(file) {
  let raw
  try { raw = readFileSync(file, 'utf8') } catch (e) {
    throw new MonitorError(`Cannot read Bambu Studio config at ${file}${e?.code ? ` (${e.code})` : ''}. Use --config-dir if Studio lives elsewhere.`)
  }
  try { return JSON.parse(raw) } catch {
    throw new MonitorError(`Bambu Studio config at ${file} is not valid JSON.`)
  }
}

function monitor(opts) {
  const cfg = loadConfig(join(opts.configDir, 'BambuStudio.conf'))
  const sn = cfg.app?.user_last_selected_machine
  if (!/^[a-z0-9]+$/i.test(sn ?? '')) throw new MonitorError('No printer is selected in Bambu Studio (open the Device page and select it).')
  const accessCode = cfg.access_code?.[sn]
  if (typeof accessCode !== 'string' || !accessCode) throw new MonitorError('No saved access code for the selected printer in Bambu Studio.')
  let host = opts.host
  if (!host) {
    const hosts = discoverHosts()
    if (hosts.length === 0) throw new MonitorError('No printer LAN address found: open the Device page in Bambu Studio while connected, or pass --host <IPv4>.')
    if (hosts.length > 1) throw new MonitorError(`Multiple printer addresses found (${hosts.join(', ')}); pass --host <IPv4>.`)
    host = hosts[0]
  }
  if (!isIPv4(host)) throw new MonitorError('Printer host must be an IPv4 address.')
  let ca
  try { ca = readFileSync(opts.ca) } catch (e) {
    throw new MonitorError(`Cannot read printer CA at ${opts.ca}${e?.code ? ` (${e.code})` : ''}. Use --ca if Bambu Studio lives elsewhere.`)
  }

  let outFd = null
  if (opts.out) {
    try { outFd = openSync(opts.out, 'a', 0o600) } catch (e) {
      throw new MonitorError(`Cannot open output file ${opts.out}${e?.code ? ` (${e.code})` : ''}.`)
    }
  }
  let finished = false, generation = 0, client = null, staleTimer = null, retryTimer = null, attempt = 0
  let lastKey = null, lastEmit = 0, pending = null, throttleTimer = null

  function dropClient() {
    generation++
    if (staleTimer) { clearTimeout(staleTimer); staleTimer = null }
    if (throttleTimer) { clearTimeout(throttleTimer); throttleTimer = null }
    pending = null
    if (client) { const c = client; client = null; c.removeAllListeners(); c.on('error', () => {}); c.end(true) }
  }
  function finish(message, code = 0) {
    if (finished) return
    finished = true
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
    dropClient()
    if (outFd !== null) { try { closeSync(outFd) } catch {} outFd = null }
    if (message) console.error(message)
    process.exitCode = code
  }
  function scheduleReconnect(reason) {
    if (finished) return
    dropClient()
    if (!opts.reconnect) { finish(reason, 1); return }
    const delay = Math.min(15000, 1000 * 2 ** Math.min(attempt, 4))
    attempt++
    console.error(`${new Date().toISOString()} monitor: ${reason} Reconnecting in ${Math.round(delay / 1000)}s.`)
    retryTimer = setTimeout(() => { retryTimer = null; connect() }, delay)
  }
  function armStale(my) {
    if (staleTimer) clearTimeout(staleTimer)
    staleTimer = setTimeout(() => {
      if (finished || my !== generation) return
      const reason = `No fresh full printer report in ${opts.timeoutSec} seconds.`
      if (opts.reconnect) scheduleReconnect(reason)
      else finish(reason, 1)
    }, opts.timeoutSec * 1000)
  }
  function writeLine(line) {
    if (outFd !== null) writeSync(outFd, line)
    else process.stdout.write(line)
  }
  function emit(record) {
    const line = (opts.text ? formatText(record) : JSON.stringify(record, null, opts.pretty ? 2 : 0)) + '\n'
    try { writeLine(line) } catch (e) {
      finish(e?.code === 'EPIPE' ? undefined : `Output failed${e?.code ? ` (${e.code})` : ''}.`, e?.code === 'EPIPE' ? 0 : 1)
      return false
    }
    lastEmit = Date.now()
    if (opts.changesOnly) lastKey = changeKey(record)
    return true
  }
  function flushPending(my) {
    throttleTimer = null
    if (finished || my !== generation || !pending) return
    const record = pending
    pending = null
    if (opts.changesOnly && changeKey(record) === lastKey) return
    emit(record)
  }
  function push(record, my) {
    if (opts.changesOnly && changeKey(record) === lastKey) return
    const now = Date.now()
    if (opts.intervalSec > 0 && lastEmit > 0 && now - lastEmit < opts.intervalSec * 1000) {
      pending = record
      if (throttleTimer) clearTimeout(throttleTimer)
      throttleTimer = setTimeout(() => flushPending(my), opts.intervalSec * 1000 - (now - lastEmit))
      return
    }
    emit(record)
  }
  function connect() {
    if (finished) return
    const my = ++generation
    const c = mqtt.connect({
      protocol: 'mqtts', host, port: 8883, reconnectPeriod: 0, connectTimeout: 6000,
      ca, rejectUnauthorized: true,
      checkServerIdentity: (_, cert) => cert.subject?.CN === sn ? undefined : Error('Wrong printer'),
      username: 'bblp', password: accessCode
    })
    client = c
    armStale(my)
    c.on('connect', () => {
      if (finished || my !== generation) return
      c.subscribe('device/' + sn + '/report', (err, grants) => {
        if (finished || my !== generation) return
        if (err || grants?.[0]?.qos === 128) scheduleReconnect('Report subscription failed.')
      })
    })
    c.on('error', err => {
      if (finished || my !== generation) return
      const detail = String(err?.code || err?.message || 'connection error').replace(/\s+/g, ' ').slice(0, 120)
      scheduleReconnect(`Could not verify or connect to the selected printer (${detail}).`)
    })
    c.on('close', () => {
      if (finished || my !== generation) return
      scheduleReconnect('Printer disconnected.')
    })
    c.on('message', (_, bytes, packet) => {
      if (finished || my !== generation) return
      if (packet.retain) return
      let p
      try { p = JSON.parse(bytes).print } catch { return }
      if (!p?.gcode_state || !Array.isArray(p.ams?.ams)) return
      attempt = 0
      const received = new Date().toISOString()
      const record = opts.raw ? { received, print: p } : { received, ...summary(p) }
      const alive = push(record, my)
      if (!opts.watch) finish()
      else if (alive !== false) armStale(my)
    })
  }
  if (outFd === null) process.stdout.on('error', e => finish(e.code === 'EPIPE' ? undefined : 'Output failed.', e.code === 'EPIPE' ? 0 : 1))
  connect()
}

function runMain() {
  let opts
  try { opts = parseArgs(process.argv.slice(2)) } catch (e) {
    console.error(e instanceof MonitorError ? e.message : 'Could not parse options.')
    process.exitCode = 2
    return
  }
  if (opts.help) { console.log(USAGE); return }
  try { monitor(opts) } catch (e) {
    console.error(e instanceof MonitorError ? e.message : 'Could not start the monitor.')
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) runMain()
