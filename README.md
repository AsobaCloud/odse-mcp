# <img src="https://raw.githubusercontent.com/AsobaCloud/odse-mcp/master/docs/odse.svg" alt="ODS-E" width="36" height="36" align="bottom" /> ODS-E Conversion

MCP server for [ODS-E](https://github.com/AsobaCloud/odse) energy telemetry conversion. AI coding/data agents call its tools over the [Model Context Protocol](https://modelcontextprotocol.io/) to convert OEM payloads into ODS-E records and validate them via the published [`odse`](https://pypi.org/project/odse/) Python package.

[![npm](https://img.shields.io/npm/v/@asobacloud/odse-mcp.svg)](https://www.npmjs.com/package/@asobacloud/odse-mcp)
[![CI](https://github.com/AsobaCloud/odse-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/AsobaCloud/odse-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

The installed **`odse`** package is the source of truth for OEM support, transform behavior, and validation semantics.

## Quick start

Set `ODSE_WORKSPACE` to an absolute path used when resolving relative `payload_file` values. If omitted, the server uses its process working directory. The server speaks MCP over **stdio** (no HTTP port).

**Prerequisite:** `python3` on `PATH` must be able to `import odse` (`pip install odse`).

### Cursor

Add to `~/.cursor/mcp.json` or the project `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "odse": {
      "command": "npx",
      "args": ["-y", "@asobacloud/odse-mcp"],
      "env": {
        "ODSE_WORKSPACE": "/absolute/path/to/your/data"
      }
    }
  }
}
```

Restart Cursor (or reload MCP servers), then ask the agent to convert or validate ODS-E data.

### Claude Code

CLI (user scope):

```bash
claude mcp add --transport stdio --scope user \
  --env ODSE_WORKSPACE=/absolute/path/to/your/data \
  odse -- npx -y @asobacloud/odse-mcp
```

Or put the same JSON under `mcpServers` in project `.mcp.json` (team-shared) or `~/.claude.json` (user-wide):

```json
{
  "mcpServers": {
    "odse": {
      "command": "npx",
      "args": ["-y", "@asobacloud/odse-mcp"],
      "env": {
        "ODSE_WORKSPACE": "/absolute/path/to/your/data"
      }
    }
  }
}
```

Verify with `claude mcp list`. Project `.mcp.json` servers need approval the first time you open the repo in Claude Code.

### Codex

CLI:

```bash
codex mcp add odse --env ODSE_WORKSPACE=/absolute/path/to/your/data -- npx -y @asobacloud/odse-mcp
```

Or edit `~/.codex/config.toml` (or project `.codex/config.toml` in a trusted project):

```toml
[mcp_servers.odse]
command = "npx"
args = ["-y", "@asobacloud/odse-mcp"]

[mcp_servers.odse.env]
ODSE_WORKSPACE = "/absolute/path/to/your/data"
```

Codex CLI, the IDE extension, and the ChatGPT desktop Codex host share this config.

### Run directly

```bash
pip install odse
npx -y @asobacloud/odse-mcp
```

Or test interactively in your browser with the MCP Inspector:

```bash
ODSE_WORKSPACE=./tests/fixtures npx @modelcontextprotocol/inspector npx -y @asobacloud/odse-mcp
```

See [docs/TUTORIAL.md](docs/TUTORIAL.md) for step-by-step telemetry ingestion workflows (auto-detection, KPI normalization, validation errors, and sample agent prompts).

## Tools

| Tool | Runtime | What it does |
|------|---------|----------------|
| `ListSupportedOEMs` | `python3` | Returns OEM source keys from the installed `odse` transformer registry, plus `odse.__version__`. |
| `ConvertToODSE` | `python3` | Calls `odse.transformer.transform` on raw CSV/JSON text or a file. Optional `source`, `asset_id`, `timezone`, `timeout`. If `source` is omitted, OEM is auto-detected from payload **content** only. |
| `ValidateODSERecord` | `python3` | Calls `odse.validate_batch` on a JSON **array** of records. |
| `DetectAnomalies` | `python3` | Detects anomalies in ODS-E telemetry via `odse.physics.inject_physical_residuals` + `odse.detectors.PhysicalHeuristicDetector` (binary dropout, thermal divergence, PR CUSUM). Requires `rated_capacity_kw`; optional detector tuning args are forwarded. |

### ConvertToODSE

| Argument | Description |
|----------|-------------|
| `payload` | Raw telemetry text (CSV or JSON) |
| `payload_file` | Path to a telemetry file (relative paths resolve against `ODSE_WORKSPACE`) |
| `source` | OEM key (e.g. `huawei`); omit to auto-detect |
| `asset_id` | Optional asset id forwarded to `odse.transform` |
| `timezone` | Optional timezone forwarded to `odse.transform` (e.g. `+02:00`) |
| `timeout` | Timeout in ms (default `120000`, max `600000`) |

Example (explicit source):

```json
{
  "name": "ConvertToODSE",
  "arguments": {
    "source": "huawei",
    "payload": "Time,Active Power(kW),Inverter State\n2024-01-01 12:00:00,12.0,0\n"
  }
}
```

Successful responses are JSON on the tool text channel, for example:

```json
{
  "records": [
    {
      "timestamp": "2024-01-01T12:00:00Z",
      "kWh": 1.0,
      "error_type": "normal",
      "error_code": "0"
    }
  ],
  "count": 1,
  "source": "huawei",
  "odse_version": "0.8.2"
}
```

Live-fetch arguments (`url`, `headers`, `body`, …) are rejected: not part of this release.

### ValidateODSERecord

Pass `records` as a **JSON string** of an array of objects. Optional `level` is forwarded to `odse.validate_batch` (default `schema`).

```json
{
  "name": "ValidateODSERecord",
  "arguments": {
    "records": "[{\"timestamp\":\"2024-01-01T12:00:00Z\",\"kWh\":1.0,\"error_type\":\"normal\"}]"
  }
}
```

Validation follows **`odse.validate_batch`** package semantics (not a separate JSON Schema checker). Extra properties and numeric bounds behave as the installed `odse` version defines them.

Tool exit code `1` becomes `isError: true` on the MCP result. Unexpected crashes are reported as errors.

### DetectAnomalies

Runs SEP-053 Level 2 anomaly detection: `inject_physical_residuals` enriches telemetry with `t_cell_expected`, `p_expected`, and `delta_p_norm`, then `PhysicalHeuristicDetector` fires `binary_dropout`, thermal-divergence, and PR-CUSUM events.

| Argument | Description |
|----------|-------------|
| `records` | Inline telemetry: JSON array of row objects or CSV text |
| `payload_file` | Path to a telemetry file (CSV/JSON); relative paths resolve against `ODSE_WORKSPACE` |
| `rated_capacity_kw` | **Required.** Rated AC capacity in kW (used by `inject_physical_residuals` + detector) |
| `tau_dropout` | Binary-dropout sensitivity threshold (default `0.5`) |
| `g_min_dropout` | Min irradiance (W/m²) for dropout detection (default `200.0`) |
| `tau_thermal` | Thermal-divergence sensitivity threshold (default `15.0`) |
| `min_consecutive` | Min consecutive rows for thermal anomaly (default `3`) |
| `k_sigma` | CUSUM drift parameter (default `0.5`) |
| `h_threshold` | CUSUM decision threshold (default `4.0`) |
| `g_min_cusum` | Min irradiance (W/m²) for CUSUM detection (default `100.0`) |
| `temp_coeff` | Temperature coefficient for expected-power model (default `-0.0035`) |
| `weather` | Optional path to hourly weather CSV (`timestamp,temp`); performs a backward `merge_asof` to supply `ambient_temperature_c` |
| `timezone` | Optional timezone hint (e.g. `+02:00`) for timestamp parsing |
| `timeout` | Timeout in ms (default `180000`, max `600000`) |

Example (detection on a noon-dropout file):

```json
{
  "name": "DetectAnomalies",
  "arguments": {
    "payload_file": "odse_telemetry_drop.csv",
    "rated_capacity_kw": 5.5
  }
}
```

Successful responses are JSON on the tool text channel, for example:

```json
{
  "anomalies": [
    {
      "timestamp": "2024-06-15 12:00:00",
      "asset_id": "unknown",
      "detector_type": "binary_dropout",
      "severity": "critical",
      "residual_value": -0.9902,
      "rule_triggered": "power < g_min_dropout AND delta_p_norm < -tau_dropout"
    }
  ],
  "count": 1,
  "rated_capacity_kw": 5.5,
  "detector": "PhysicalHeuristicDetector",
  "detector_params": { "rated_capacity_kw": 5.5, "temp_coeff": -0.0035 },
  "odse_version": "0.12.0"
}
```

## Requirements

| Runtime | Required for |
|---------|----------------|
| Node.js ≥ 22 | MCP server |
| Python 3 + [`odse`](https://pypi.org/project/odse/) | All tools (`pip install odse`) |

## Architecture

```
rules/*.json          → tool schemas + execution specs
scripts/*.py          → odse wrappers (list / convert / validate)
src/loader.ts         → bundled rules
src/runner.ts         → spawn, timeouts, exit-code → isError
src/index.ts          → MCP stdio server
bin/cli.js            → npx / bin entrypoint
```

## Development

```bash
git clone https://github.com/AsobaCloud/odse-mcp.git
cd odse-mcp
python3 -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install odse
npm install
npm run build
npm test
```

| Script | Purpose |
|--------|---------|
| `npm run build` | Compile TypeScript → `dist/` |
| `npm test` | E2E via real MCP `Client` + fixture assertions |
| `npm start` | Run the server on stdio |
| `npm run dev` | `node --watch` on `dist/` |

Local MCP config (instead of npx):

```json
{
  "mcpServers": {
    "odse": {
      "command": "node",
      "args": ["/absolute/path/to/odse-mcp/dist/index.js"],
      "env": {
        "ODSE_WORKSPACE": "/absolute/path/to/your/data",
        "PATH": "/absolute/path/to/odse-mcp/.venv/bin:/usr/bin:/bin"
      }
    }
  }
}
```

Ensure the `PATH` (or environment) makes `python3` resolve to an interpreter that can `import odse`.

## Releasing

CI runs build + E2E on every push/PR (Node 22 + `pip install odse`). To publish a new version:

1. Bump `version` in `package.json`
2. Commit, push, and create a GitHub Release (`gh release create vX.Y.Z --generate-notes`)
3. `.github/workflows/publish.yml` publishes to npm (Trusted Publisher / OIDC, or `NPM_TOKEN` if configured)

## License

MIT © [Asoba](https://asoba.co)
