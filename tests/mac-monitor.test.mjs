import test from 'node:test'
import assert from 'node:assert/strict'
import { summary, formatText, parseArgs, parseLsofHosts, changeKey } from '../scripts/mac-monitor.mjs'

test('summary keeps local-only job/printer fields and converts printer values', () => {
  const s = summary({
    subtask_name: 'private job', gcode_file: 'private.gcode', gcode_state: 'RUNNING',
    mc_percent: 42, mc_remaining_time: 17, layer_num: 3, total_layer_num: 10,
    bed_temper: 60, chamber_temper: 35, wifi_signal: '-52 dBm',
    device: {
      name: 'My X2D', model: 'X2D', sw_ver: '01.02.03',
      extruder: { info: [{ id: 0, temp: 220 * 65536 + 202 }, { id: 1, temp: 30 }] },
      nozzle: { info: [{ id: 0, diameter: 0.4, type: 'HS' }] }
    },
    hms: [{ attr: 0x0C000400, code: 0x0002001A, msg: 'Nozzle warning' }], print_error: 0,
    ipcam: { resolution: '1080p', ipcam_record: 'enable', timelapse: 'disable', rtsp_url: 'rtsps://private' },
    sdcard: false,
    ams: { tray_now: '5', ams: [{ id: '1', temp: '26.4', humidity_raw: '17', dry_time: 0,
      dry_setting: { dry_filament: 'PLA' },
      tray: [{ id: '1', tray_type: 'PETG', tray_sub_brands: 'PETG Basic', tray_color: '161616FF', remain: -1 }] }] },
    vir_slot: [{ id: '254', tray_type: 'PLA', tray_sub_brands: 'PLA Basic', tray_color: 'FFFFFFFF' }, { id: '255' }]
  })
  assert.equal(s.version, 1)
  assert.equal(s.jobName, 'private job')
  assert.equal(s.gcodeFile, 'private.gcode')
  assert.equal(s.deviceName, 'My X2D')
  assert.equal(s.model, 'X2D')
  assert.equal(s.firmware, '01.02.03')
  assert.equal(s.wifiSignal, '-52 dBm')
  assert.deepEqual(s.extruders, [{ id: 0, currentC: 202, targetC: 220 }, { id: 1, currentC: 30, targetC: 0 }])
  assert.deepEqual(s.nozzles, [{ id: 0, type: 'HS', diameterMm: 0.4 }])
  assert.deepEqual(s.errors, [{ attr: 0x0C000400, code: 0x0002001A, hex: '0C00_0400_0002_001A', msg: 'Nozzle warning' }])
  assert.equal(s.activeTray, 5)
  assert.deepEqual(s.ams[0].trays, [{ slot: 2, globalSlot: 5, loaded: true, material: 'PETG', brand: 'PETG Basic', rgba: '161616FF', remainingPercent: null }])
  assert.equal(s.ams[0].dryTime, 0)
  assert.deepEqual(s.ams[0].drySetting, { dry_filament: 'PLA' })
  assert.equal(s.camera.resolution, '1080p')
  assert.equal(s.camera.timelapse, 'disable')
  assert.equal(s.camera.rtspConfigured, true)
  assert.deepEqual(s.externalSpools, [{ id: '254', material: 'PLA', brand: 'PLA Basic', rgba: 'FFFFFFFF' }])
})

test('summary keeps zero and unknown spool levels distinct and copes with missing device fields', () => {
  const s = summary({
    gcode_state: 'IDLE', ams: { ams: [{ id: '0', tray: [{ id: '0', tray_type: 'PLA', remain: -1 }, { id: '3', tray_type: 'PLA', remain: 0 }] }] }
  })
  assert.equal(s.jobName, null)
  assert.equal(s.extruders, null)
  assert.equal(s.nozzles, null)
  assert.equal(s.activeTray, null)
  assert.deepEqual(s.ams[0].trays.map(t => [t.slot, t.remainingPercent, t.loaded]), [[1, null, false], [4, 0, false]])
})

test('formatText gives one readable line', () => {
  const line = formatText({
    received: '2026-12-27T00:00:00.000Z', state: 'RUNNING', percent: 42, minutesLeft: 17,
    layer: 3, layers: 10, jobName: 'cube', bedC: 60,
    extruders: [{ id: 0, currentC: 202, targetC: 220 }],
    ams: [{ id: '0', tempC: '26.4', humidityPercent: '17', trays: [{ slot: 1, material: 'PLA', remainingPercent: 100, loaded: true }] }],
    errors: [{ hex: '0C00_0400_0001_0007' }]
  })
  assert.match(line, /RUNNING 42% \(~17 min left\)/)
  assert.match(line, /layer 3\/10 \| job "cube" \| bed 60°C/)
  assert.match(line, /E0 202\/220°C/)
  assert.match(line, /AMS0 26\.4°C 17% \[1:PLA 100%\*\]/)
  assert.match(line, /errors:1/)
})

test('parseArgs handles flags, values and positional IPv4', () => {
  const d = parseArgs([])
  assert.equal(d.timeoutSec, 30)
  assert.equal(d.watch, false)
  assert.equal(d.reconnect, false)
  assert.equal(d.host, undefined)
  const a = parseArgs(['--host', '192.168.1.92', '--watch', '--reconnect', '--text', '--timeout', '5'])
  assert.equal(a.host, '192.168.1.92')
  assert.equal(a.watch, true)
  assert.equal(a.reconnect, true)
  assert.equal(a.text, true)
  assert.equal(a.timeoutSec, 5)
  assert.equal(parseArgs(['--host=192.168.1.92', '--pretty']).host, '192.168.1.92')
  assert.equal(parseArgs(['192.168.1.92']).host, '192.168.1.92')
  assert.equal(parseArgs(['--help']).help, true)
  assert.throws(() => parseArgs(['--host', 'bad']), /--host needs an IPv4/)
  assert.throws(() => parseArgs(['not-an-ip']), /Unexpected argument/)
  assert.throws(() => parseArgs(['--timeout', '0']), /positive number/)
  assert.throws(() => parseArgs(['--timeout']), /needs a value/)
  assert.throws(() => parseArgs(['--bogus']), /Unknown option/)
  assert.throws(() => parseArgs(['--text', '--raw']), /--text or --raw/)
})

test('parseLsofHosts extracts deduplicated private printer addresses', () => {
  const out = 'p123\nf42\nn192.168.1.211:50000->192.168.1.92:8883\nf43\nn192.168.1.211:50001->192.168.1.92:8883\nn192.168.1.211:50002->10.0.0.5:8883\nn192.168.1.211:50003->8.8.8.8:8883\n'
  assert.deepEqual(parseLsofHosts(out), ['192.168.1.92', '10.0.0.5'])
})

test('changeKey ignores temperature/humidity noise but catches meaningful changes', () => {
  const base = {
    state: 'RUNNING', percent: 10, minutesLeft: 20, layer: 1, layers: 10, jobName: 'x', printError: 0,
    errors: [], activeTray: 0, externalSpools: null, bedC: 60, wifiSignal: '-50',
    ams: [{ id: '0', tempC: '25', humidityPercent: '20', trays: [{ slot: 1, globalSlot: 0, material: 'PLA', remainingPercent: 50, loaded: true }] }]
  }
  const noisy = { ...base, bedC: 61, wifiSignal: '-52', ams: [{ ...base.ams[0], tempC: '27', humidityPercent: '22' }] }
  assert.equal(changeKey(base), changeKey(noisy))
  assert.notEqual(changeKey(base), changeKey({ ...base, percent: 11 }))
  assert.notEqual(changeKey(base), changeKey({ ...base, activeTray: 1 }))
  assert.notEqual(changeKey(base), changeKey({ ...base, ams: [{ ...base.ams[0], trays: [{ ...base.ams[0].trays[0], remainingPercent: 49 }] }] }))
  assert.notEqual(changeKey(base), changeKey({ ...base, errors: [{ hex: '0C00_0400_0001_0007' }] }))
})

test('parseArgs accepts watch noise controls and output file', () => {
  const o = parseArgs(['--watch', '--changes-only', '--interval', '2.5', '--out', '/tmp/monitor.jsonl'])
  assert.equal(o.watch, true)
  assert.equal(o.changesOnly, true)
  assert.equal(o.intervalSec, 2.5)
  assert.equal(o.out, '/tmp/monitor.jsonl')
  assert.equal(parseArgs(['--out=/tmp/x']).out, '/tmp/x')
  assert.throws(() => parseArgs(['--interval', '0']), /positive number/)
  assert.throws(() => parseArgs(['--out']), /needs a value/)
  assert.throws(() => parseArgs(['--changes-only', '--raw']), /--changes-only cannot be used with --raw/)
})
