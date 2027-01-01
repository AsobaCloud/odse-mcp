/**
 * End-to-end validation of odse-mcp.
 *
 * Uses the real MCP Client + StdioClientTransport against the built server.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..')
const SERVER = path.join(ROOT, 'dist', 'index.js')
const FIXTURES = path.join(__dirname, 'fixtures')

const REQUIRED_TOOLS = ['ListSupportedOEMs', 'ConvertToODSE', 'ValidateODSERecord', 'DetectAnomalies']

function textOf(result) {
  assert.ok(Array.isArray(result.content), 'tool result must include content[]')
  const text = result.content
    .filter(c => c.type === 'text')
    .map(c => c.text)
    .join('\n')
  assert.ok(text.length > 0, 'tool result text must be non-empty')
  return text
}

function parseJson(result) {
  return JSON.parse(textOf(result))
}

function assertOk(result) {
  assert.ok(!result.isError, `expected success, got: ${textOf(result)}`)
}

function assertErr(result) {
  assert.equal(result.isError, true, `expected isError, got: ${textOf(result)}`)
}

function pythonPath() {
  const venvBin = path.join(ROOT, '.venv', 'bin')
  const parts = [venvBin, process.env.PATH ?? ''].filter(Boolean)
  return parts.join(path.delimiter)
}

async function withClient(workspace, fn) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: {
      ...getDefaultEnvironment(),
      ODSE_WORKSPACE: workspace,
      PATH: pythonPath(),
    },
    stderr: 'pipe',
  })

  const client = new Client({ name: 'odse-mcp-test', version: '1.0.0' })
  await client.connect(transport)

  try {
    return await fn(client)
  } finally {
    await client.close().catch(() => {})
  }
}

async function runTests() {
  console.log('\nE2E: odse-mcp via real MCP Client\n')

  assert.ok(fs.existsSync(SERVER), `Build missing: ${SERVER} (run npm run build)`)

  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'odse-mcp-e2e-'))
  fs.copyFileSync(path.join(FIXTURES, 'huawei.csv'), path.join(workspace, 'huawei.csv'))
  fs.copyFileSync(path.join(FIXTURES, 'enphase.json'), path.join(workspace, 'enphase.json'))
  fs.copyFileSync(path.join(FIXTURES, 'huawei_kpi.csv'), path.join(workspace, 'huawei_kpi.csv'))
  fs.copyFileSync(path.join(FIXTURES, 'odse_telemetry_drop.csv'), path.join(workspace, 'odse_telemetry_drop.csv'))
  fs.copyFileSync(path.join(FIXTURES, 'odse_telemetry_multi_detector.csv'), path.join(workspace, 'odse_telemetry_multi_detector.csv'))
  fs.copyFileSync(path.join(FIXTURES, 'odse_telemetry_thermal.csv'), path.join(workspace, 'odse_telemetry_thermal.csv'))
  fs.copyFileSync(path.join(FIXTURES, 'odse_weather_hourly.csv'), path.join(workspace, 'odse_weather_hourly.csv'))

  await withClient(workspace, async client => {
    let step = 0
    const next = label => {
      step += 1
      console.log(`${step}. ${label}...`)
    }

    next('listTools returns all bundled tools')
    const listed = await client.listTools()
    const names = listed.tools.map(t => t.name).sort()
    assert.deepEqual(names, [...REQUIRED_TOOLS].sort())
    console.log('   ✓ ListSupportedOEMs, ConvertToODSE, ValidateODSERecord, DetectAnomalies')

    next('ListSupportedOEMs returns OEM keys and odse version')
    const oemsResult = await client.callTool({ name: 'ListSupportedOEMs', arguments: {} })
    assertOk(oemsResult)
    const oemsBody = parseJson(oemsResult)
    assert.ok(Array.isArray(oemsBody.oems) && oemsBody.oems.length > 0)
    assert.ok(oemsBody.oems.includes('huawei'))
    assert.equal(typeof oemsBody.odse_version, 'string')
    assert.ok(oemsBody.odse_version.length > 0)
    console.log(`   ✓ ${oemsBody.count} OEMs, odse ${oemsBody.odse_version}`)

    next('ConvertToODSE with explicit huawei source')
    const huaweiPayload = fs.readFileSync(path.join(workspace, 'huawei.csv'), 'utf8')
    const convert = await client.callTool({
      name: 'ConvertToODSE',
      arguments: { payload: huaweiPayload, source: 'huawei' },
    })
    assertOk(convert)
    const converted = parseJson(convert)
    assert.equal(converted.source, 'huawei')
    assert.ok(converted.count >= 1)
    const rec = converted.records[0]
    assert.ok(rec.timestamp && typeof rec.kWh === 'number' && rec.error_type)
    assert.equal(typeof converted.odse_version, 'string')
    console.log('   ✓ records include timestamp, kWh, error_type')

    next('ConvertToODSE rejects unsupported source')
    const badSource = await client.callTool({
      name: 'ConvertToODSE',
      arguments: { payload: huaweiPayload, source: 'acme-inverter' },
    })
    assertErr(badSource)
    const badSourceText = textOf(badSource)
    assert.match(badSourceText, /acme-inverter/i)
    assert.match(badSourceText, /huawei/)
    console.log('   ✓ unsupported source names OEM and lists supported keys')

    next('ConvertToODSE rejects empty payload')
    const empty = await client.callTool({
      name: 'ConvertToODSE',
      arguments: { payload: '   ' },
    })
    assertErr(empty)
    assert.match(textOf(empty), /empty/i)
    console.log('   ✓ empty payload isError')

    next('ConvertToODSE auto-detects enphase from content')
    const enphasePayload = fs.readFileSync(path.join(workspace, 'enphase.json'), 'utf8')
    const detected = await client.callTool({
      name: 'ConvertToODSE',
      arguments: { payload: enphasePayload },
    })
    assertOk(detected)
    const detectedBody = parseJson(detected)
    assert.equal(detectedBody.detected_source, 'enphase')
    assert.ok(detectedBody.count >= 1)
    console.log('   ✓ detected_source=enphase')

    next('ConvertToODSE resolves relative payload_file')
    const fromFile = await client.callTool({
      name: 'ConvertToODSE',
      arguments: { payload_file: 'huawei.csv', source: 'huawei' },
    })
    assertOk(fromFile)
    assert.ok(parseJson(fromFile).count >= 1)
    console.log('   ✓ relative payload_file resolved')

    next('ConvertToODSE maps per-phase Huawei KPI columns (odse 0.11.0)')
    const kpiPayload = fs.readFileSync(path.join(workspace, 'huawei_kpi.csv'), 'utf8')
    const kpi = await client.callTool({
      name: 'ConvertToODSE',
      arguments: { payload: kpiPayload, source: 'huawei' },
    })
    assertOk(kpi)
    const kpiBody = parseJson(kpi)
    assert.ok(kpiBody.count >= 1)
    const kpiRec = kpiBody.records[0]
    // SEP-051: FusionSolar KPI columns map to per-phase + DC + power fields
    assert.ok(kpiRec.voltage_ac_l1 !== undefined && typeof kpiRec.voltage_ac_l1 === 'number')
    assert.ok(kpiRec.voltage_ac_l2 !== undefined && typeof kpiRec.voltage_ac_l2 === 'number')
    assert.ok(kpiRec.voltage_ac_l3 !== undefined && typeof kpiRec.voltage_ac_l3 === 'number')
    assert.equal(kpiRec.voltage_dc, 580.3)
    assert.equal(kpiRec.kW, 12.05)
    console.log('   ✓ a_u/b_u/c_u → voltage_ac_l1/l2/l3, pv1_u → voltage_dc, active_power → kW')

    next('ValidateODSERecord accepts conformant array')
    const validRecs = JSON.stringify([
      { timestamp: '2024-01-01T12:00:00Z', kWh: 1.0, error_type: 'normal' },
    ])
    const valid = await client.callTool({
      name: 'ValidateODSERecord',
      arguments: { records: validRecs },
    })
    assertOk(valid)
    const validBody = parseJson(valid)
    assert.equal(validBody.valid, true)
    assert.equal(typeof validBody.odse_version, 'string')
    console.log('   ✓ valid=true with odse_version')

    next('ValidateODSERecord flags missing error_type')
    const missing = await client.callTool({
      name: 'ValidateODSERecord',
      arguments: {
        records: JSON.stringify([
          { timestamp: '2024-01-01T12:00:00Z', kWh: 1.0, error_type: 'normal' },
          { timestamp: '2024-01-01T12:00:00Z', kWh: 1.0 },
        ]),
      },
    })
    assertOk(missing)
    const missingBody = parseJson(missing)
    assert.equal(missingBody.valid, false)
    assert.ok(missingBody.errors.some(e => e.index === 1 && /error_type/.test(e.field || e.message)))
    console.log('   ✓ invalid with index + field')

    next('ValidateODSERecord rejects non-array input')
    const notArray = await client.callTool({
      name: 'ValidateODSERecord',
      arguments: {
        records: JSON.stringify({
          timestamp: '2024-01-01T12:00:00Z',
          kWh: 1.0,
          error_type: 'normal',
        }),
      },
    })
    assertErr(notArray)
    assert.match(textOf(notArray), /array of records/i)
    console.log('   ✓ non-array isError')

    next('DetectAnomalies detects binary_dropout on noon-drop fixture')
    const detect = await client.callTool({
      name: 'DetectAnomalies',
      arguments: {
        payload_file: 'odse_telemetry_drop.csv',
        rated_capacity_kw: 5.5,
      },
    })
    assertOk(detect)
    const detectBody = parseJson(detect)
    assert.ok(Array.isArray(detectBody.anomalies), 'anomalies must be an array')
    assert.ok(detectBody.anomalies.length >= 1, `expected >=1 anomaly, got ${detectBody.anomalies.length}`)
    const dropout = detectBody.anomalies.find(a => a.detector_type === 'binary_dropout')
    assert.ok(dropout, 'expected a binary_dropout event')
    assert.equal(dropout.severity, 'critical')
    assert.equal(detectBody.detector, 'PhysicalHeuristicDetector')
    assert.ok(detectBody.odse_version, 'odse_version must be present')
    console.log(`   ✓ binary_dropout critical at ${dropout.timestamp}`)

    next('DetectAnomalies reports missing rated_capacity_kw')
    const noCap = await client.callTool({
      name: 'DetectAnomalies',
      arguments: {
        payload_file: 'odse_telemetry_drop.csv',
      },
    })
    assertErr(noCap)
    assert.match(textOf(noCap), /rated_capacity_kw/i)
    console.log('   ✓ missing rated_capacity_kw rejected')

    next('DetectAnomalies reports missing required columns')
    const noIrr = await client.callTool({
      name: 'DetectAnomalies',
      arguments: {
        payload_file: 'huawei.csv',
        rated_capacity_kw: 5.5,
      },
    })
    assertErr(noIrr)
    assert.match(textOf(noIrr), /poa_irradiance|irradiance/)
    console.log('   ✓ missing poa_irradiance column rejected')

    next('DetectAnomalies rejects missing telemetry file')
    const detectMissingFile = await client.callTool({
      name: 'DetectAnomalies',
      arguments: {
        payload_file: 'nonexistent.csv',
        rated_capacity_kw: 5.5,
      },
    })
    assertErr(detectMissingFile)
    assert.match(textOf(detectMissingFile), /not found/i)
    console.log('   ✓ missing telemetry file rejected')

    next('DetectAnomalies detects multiple detector types on multi-event fixture')
    const multi = await client.callTool({
      name: 'DetectAnomalies',
      arguments: {
        payload_file: 'odse_telemetry_multi_detector.csv',
        rated_capacity_kw: 5.5,
      },
    })
    assertOk(multi)
    const multiBody = parseJson(multi)
    const multiTypes = new Set(multiBody.anomalies.map(a => a.detector_type))
    assert.ok(multiTypes.has('binary_dropout'), `expected binary_dropout, got ${[...multiTypes]}`)
    assert.ok(multiTypes.has('rolling_cusum'), `expected rolling_cusum, got ${[...multiTypes]}`)
    console.log(`   ✓ detected ${multiBody.anomalies.length} events across ${[...multiTypes].sort()}`)

    next('DetectAnomalies detects thermal_divergence with inverter temperature column')
    const thermal = await client.callTool({
      name: 'DetectAnomalies',
      arguments: {
        payload_file: 'odse_telemetry_thermal.csv',
        rated_capacity_kw: 5.5,
      },
    })
    assertOk(thermal)
    const thermalBody = parseJson(thermal)
    const thermalEvents = thermalBody.anomalies.filter(a => a.detector_type === 'thermal_divergence')
    assert.ok(thermalEvents.length >= 3, `expected >=3 thermal_divergence events, got ${thermalEvents.length}`)
    assert.equal(thermalEvents[0].severity, 'warning')
    console.log(`   ✓ ${thermalEvents.length} thermal_divergence events (warning)`)

    next('DetectAnomalies merges weather via backward merge_asof (--weather)')
    const weather = await client.callTool({
      name: 'DetectAnomalies',
      arguments: {
        payload_file: 'odse_telemetry_drop.csv',
        rated_capacity_kw: 5.5,
        weather: 'odse_weather_hourly.csv',
      },
    })
    assertOk(weather)
    const weatherBody = parseJson(weather)
    assert.ok(Array.isArray(weatherBody.anomalies))
    const weatherDropout = weatherBody.anomalies.find(a => a.detector_type === 'binary_dropout')
    assert.ok(weatherDropout, 'weather merge still surfaces the noon dropout')
    assert.equal(weatherDropout.severity, 'critical')
    console.log('   ✓ weather merge_asof applied; binary_dropout still detected')

    next('DetectAnomalies rejects malformed weather file (missing temp column)')
    // huawei.csv has Time/Active Power/Inverter State -> no timestamp+temp after normalization
    const badWeather = await client.callTool({
      name: 'DetectAnomalies',
      arguments: {
        payload_file: 'odse_telemetry_drop.csv',
        rated_capacity_kw: 5.5,
        weather: 'huawei.csv',
      },
    })
    assertErr(badWeather)
    assert.match(textOf(badWeather), /temp|weather/i)
    console.log('   ✓ malformed weather file rejected')

    next('DetectAnomalies forwards detector tuning args to PhysicalHeuristicDetector')
    const forwarded = await client.callTool({
      name: 'DetectAnomalies',
      arguments: {
        payload_file: 'odse_telemetry_drop.csv',
        rated_capacity_kw: 5.5,
        tau_dropout: 0.7,
        k_sigma: 0.9,
      },
    })
    assertOk(forwarded)
    const forwardedBody = parseJson(forwarded)
    const params = forwardedBody.detector_params ?? {}
    assert.equal(params.tau_dropout, 0.7)
    assert.equal(params.k_sigma, 0.9)
    assert.equal(params.rated_capacity_kw, 5.5)
    console.log('   ✓ detector_params echo reflects forwarded args')

    next('DetectAnomalies accepts inline JSON records (no payload_file)')
    const inlineCsv = fs.readFileSync(path.join(workspace, 'odse_telemetry_drop.csv'), 'utf8')
    // Build inline JSON records from the CSV fixture
    const rows = inlineCsv.trim().split(/\r?\n/).slice(1).map(line => {
      const [ts, kw, poa, amb] = line.split(',')
      return { timestamp: ts, kW: Number(kw), poa_irradiance: Number(poa), ambient_temperature_c: Number(amb) }
    })
    const inline = await client.callTool({
      name: 'DetectAnomalies',
      arguments: {
        records: JSON.stringify(rows),
        rated_capacity_kw: 5.5,
      },
    })
    assertOk(inline)
    const inlineBody = parseJson(inline)
    const inlineDropout = inlineBody.anomalies.find(a => a.detector_type === 'binary_dropout')
    assert.ok(inlineDropout, 'inline records produced the expected binary_dropout')
    assert.equal(inlineDropout.severity, 'critical')
    console.log('   ✓ inline JSON records handled')

    next('Live-fetch args are rejected')
    const live = await client.callTool({
      name: 'ConvertToODSE',
      arguments: { payload: huaweiPayload, url: 'https://example.com/data' },
    })
    assertErr(live)
    assert.match(textOf(live), /live-fetch/i)
    console.log('   ✓ live-fetch not part of this release')

    next('Unknown tool returns isError without crashing the session')
    const unknown = await client.callTool({ name: 'NotARealTool', arguments: {} })
    assertErr(unknown)
    assert.match(textOf(unknown), /Unknown tool/)
    const stillOk = await client.listTools()
    assert.ok(stillOk.tools.length >= 3)
    console.log('   ✓ session still healthy')

    next('ConvertToODSE forwards asset_id and positive timezone')
    const withTz = await client.callTool({
      name: 'ConvertToODSE',
      arguments: {
        payload: huaweiPayload,
        source: 'huawei',
        asset_id: 'inv-e2e-01',
        timezone: '+02:00',
      },
    })
    assertOk(withTz)
    assert.ok(parseJson(withTz).count >= 1)
    console.log('   ✓ asset_id and +02:00 timezone accepted')

    next('ConvertToODSE accepts negative timezone offset (-05:00)')
    const withNegTz = await client.callTool({
      name: 'ConvertToODSE',
      arguments: {
        payload: huaweiPayload,
        source: 'huawei',
        timezone: '-05:00',
      },
    })
    assertOk(withNegTz)
    assert.ok(parseJson(withNegTz).count >= 1)
    console.log('   ✓ -05:00 timezone accepted')

    next('ConvertToODSE reports missing payload_file')
    const missingFile = await client.callTool({
      name: 'ConvertToODSE',
      arguments: { payload_file: 'nonexistent.csv', source: 'huawei' },
    })
    assertErr(missingFile)
    assert.match(textOf(missingFile), /not found/i)
    console.log('   ✓ missing payload_file isError')

    next('ValidateODSERecord rejects malformed JSON and non-dict items')
    const badJson = await client.callTool({
      name: 'ValidateODSERecord',
      arguments: { records: '{bad json' },
    })
    assertErr(badJson)
    assert.match(textOf(badJson), /valid JSON/i)

    const nonDict = await client.callTool({
      name: 'ValidateODSERecord',
      arguments: { records: '[123, "abc"]' },
    })
    assertErr(nonDict)
    assert.match(textOf(nonDict), /array of records/i)
    console.log('   ✓ malformed JSON and non-dict items rejected')

    next('ValidateODSERecord defaults empty level to schema')
    const emptyLevel = await client.callTool({
      name: 'ValidateODSERecord',
      arguments: { records: validRecs, level: '' },
    })
    assertOk(emptyLevel)
    const emptyLevelBody = parseJson(emptyLevel)
    assert.equal(emptyLevelBody.valid, true)
    assert.equal(emptyLevelBody.level, 'schema')
    console.log('   ✓ empty level defaults to schema')
  })

  fs.rmSync(workspace, { recursive: true, force: true })
  console.log('\n✓ All E2E MCP validations passed\n')
}

runTests().catch(err => {
  console.error('\n✗ E2E failed:', err)
  process.exit(1)
})
