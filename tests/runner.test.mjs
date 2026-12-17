/**
 * Unit and contract tests for dist/runner.js, dist/loader.js, and rules/*.json.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadToolConfigs } from '../dist/loader.js'
import { runTool } from '../dist/runner.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..')

function makeTempScript(dir, name, content) {
  const filePath = path.join(dir, name)
  fs.writeFileSync(filePath, content, 'utf8')
  return filePath
}

function makeToolConfig(scriptPath, overrides = {}) {
  return {
    name: 'TestTool',
    description: 'Test tool',
    input_schema: { type: 'object', properties: {} },
    execution: {
      runtime: 'node',
      script: scriptPath,
      args: [],
      default_timeout: 5000,
      max_timeout: 10000,
      ...overrides,
    },
  }
}

describe('runTool behavioral tests', () => {
  it('kills process and returns timeout error when default_timeout is exceeded', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'odse-runner-timeout-'))
    try {
      const script = makeTempScript(tmp, 'slow.mjs', 'setTimeout(() => {}, 10000)')
      const config = makeToolConfig(script, { default_timeout: 150 })
      const res = await runTool(config, {}, tmp)
      assert.equal(res.is_error, true)
      assert.match(res.content, /timed out after 150ms/i)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('does not immediately SIGKILL on non-positive timeout (timeout <= 0)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'odse-runner-neg-timeout-'))
    try {
      const script = makeTempScript(tmp, 'fast.mjs', 'console.log(JSON.stringify({ ok: true }))')
      const config = makeToolConfig(script, { default_timeout: 5000 })
      const res = await runTool(config, { timeout: 0 }, tmp)
      assert.equal(res.is_error, false, `Expected success or non-timeout, got: ${res.content}`)
      assert.deepEqual(JSON.parse(res.content), { ok: true })
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('returns is_error=true when stdout exceeds OUTPUT_CAP instead of truncated JSON', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'odse-runner-cap-'))
    try {
      const script = makeTempScript(
        tmp,
        'large.mjs',
        'process.stdout.write(JSON.stringify({ data: "x".repeat(1_100_000) }))'
      )
      const config = makeToolConfig(script)
      const res = await runTool(config, {}, tmp)
      assert.equal(res.is_error, true, 'Expected is_error=true when output exceeds OUTPUT_CAP')
      assert.match(res.content, /output.*(limit|exceeded|cap|1mb|1\s*mb)/i)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('falls back to stderr when exit code is 1 and stdout is empty', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'odse-runner-err-'))
    try {
      const script = makeTempScript(
        tmp,
        'err.mjs',
        'console.error("fatal stderr detail"); process.exit(1)'
      )
      const config = makeToolConfig(script)
      const res = await runTool(config, {}, tmp)
      assert.equal(res.is_error, true)
      assert.match(res.content, /fatal stderr detail/)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('returns is_error=true on non-0/1 exit codes', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'odse-runner-exit2-'))
    try {
      const script = makeTempScript(tmp, 'exit2.mjs', 'console.error("bad args"); process.exit(2)')
      const config = makeToolConfig(script)
      const res = await runTool(config, {}, tmp)
      assert.equal(res.is_error, true)
      assert.match(res.content, /bad args/)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('returns Script not found error when script does not exist', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'odse-runner-missing-'))
    try {
      const config = makeToolConfig(path.join(tmp, 'missing.mjs'))
      const res = await runTool(config, {}, tmp)
      assert.equal(res.is_error, true)
      assert.match(res.content, /Script not found/)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('rules and script contract parity', () => {
  it('every {{key}} in rules/*.json exists in input_schema and every --flag exists in target script', () => {
    const tools = loadToolConfigs()
    assert.equal(tools.size, 3)

    for (const [name, config] of tools.entries()) {
      const scriptPath = path.resolve(ROOT, config.execution.script)
      assert.ok(fs.existsSync(scriptPath), `${name}: missing script ${scriptPath}`)
      const scriptSource = fs.readFileSync(scriptPath, 'utf8')

      const args = config.execution.args ?? []
      for (const arg of args) {
        if (arg.startsWith('{{') && arg.endsWith('}}')) {
          const key = arg.slice(2, -2)
          assert.ok(
            Object.hasOwn(config.input_schema.properties, key),
            `${name}: placeholder {{${key}}} missing from input_schema.properties`
          )
        } else if (arg.startsWith('--')) {
          assert.ok(
            scriptSource.includes(arg),
            `${name}: CLI flag ${arg} not found in ${config.execution.script}`
          )
        }
      }
    }
  })
})
