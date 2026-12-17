# ODS-E MCP Tutorial: Telemetry Ingestion Workflows

This guide walks through testing `odse-mcp` interactively and running end-to-end telemetry ingestion workflows (`ConvertToODSE` -> `ValidateODSERecord`). All examples below were verified against `odse 0.12.0` and the sample files in [`tests/fixtures/`](../tests/fixtures/).

---

## 1. 60-Second Interactive Smoke Test (MCP Inspector)

Before wiring `odse-mcp` into an editor or agent, you can test every tool in a browser UI with the official [MCP Inspector](https://modelcontextprotocol.io/docs/tools/inspector):

```bash
pip install odse
ODSE_WORKSPACE=./tests/fixtures npx @modelcontextprotocol/inspector npx -y @asobacloud/odse-mcp
```

If you are running from a local clone after `npm run build`:

```bash
ODSE_WORKSPACE=./tests/fixtures npx @modelcontextprotocol/inspector node dist/index.js
```

In the Inspector UI:
1. Open **Tools** -> click **List Tools** (`ListSupportedOEMs`, `ConvertToODSE`, `ValidateODSERecord`).
2. Run **ListSupportedOEMs** with `{}` to confirm `python3` can `import odse` and see the supported OEM keys.

---

## 2. Workflow 1: Auto-Detect OEM & Validate (`enphase.json`)

When ingesting files from a known directory (`ODSE_WORKSPACE`), pass a relative `payload_file` and omit `source` to let `odse-mcp` auto-detect the OEM from payload field names.

### Step 1: Convert (`ConvertToODSE`)

```json
{
  "name": "ConvertToODSE",
  "arguments": {
    "payload_file": "enphase.json"
  }
}
```

Response:

```json
{
  "records": [
    {
      "timestamp": "2024-01-01T12:00:00Z",
      "kWh": 1.2,
      "error_type": "normal"
    }
  ],
  "count": 1,
  "source": "enphase",
  "odse_version": "0.12.0",
  "detected_source": "enphase"
}
```

### Step 2: Validate (`ValidateODSERecord`)

Pass the `records` array (as a JSON string) to `ValidateODSERecord`:

```json
{
  "name": "ValidateODSERecord",
  "arguments": {
    "records": "[{\"timestamp\": \"2024-01-01T12:00:00Z\", \"kWh\": 1.2, \"error_type\": \"normal\"}]"
  }
}
```

Response:

```json
{
  "valid": true,
  "total": 1,
  "valid_count": 1,
  "invalid_count": 0,
  "errors": [],
  "summary": "1/1 valid, 0 errors",
  "level": "schema",
  "odse_version": "0.12.0",
  "schema": "odse.validate_batch"
}
```

---

## 3. Workflow 2: Normalize Inverter KPIs with `asset_id` and `timezone` (`huawei_kpi.csv`)

For production ingestion pipelines where you know the OEM, asset identifier, and site UTC offset, pass `source`, `asset_id`, and `timezone` explicitly (both positive like `+02:00` and negative like `-05:00` offsets are supported).

```json
{
  "name": "ConvertToODSE",
  "arguments": {
    "payload_file": "huawei_kpi.csv",
    "source": "huawei",
    "asset_id": "inv-site-a-01",
    "timezone": "+02:00"
  }
}
```

Response:

```json
{
  "records": [
    {
      "timestamp": "2024-01-01T12:00:00+02:00",
      "kWh": 1.0,
      "error_type": "normal",
      "error_code": "0",
      "voltage_ac_l1": 286.1,
      "voltage_ac_l2": 285.9,
      "voltage_ac_l3": 286.3,
      "voltage_dc": 580.3,
      "kW": 12.05,
      "asset_id": "inv-site-a-01"
    }
  ],
  "count": 1,
  "source": "huawei",
  "odse_version": "0.12.0"
}
```

Notice how Huawei KPI columns (`a_u`, `b_u`, `c_u`, `pv1_u`, `active_power`) are automatically mapped to standardized ODS-E fields (`voltage_ac_l1/l2/l3`, `voltage_dc`, `kW`).

---

## 4. Workflow 3: Catch Non-Conformant Records Before Storage

`ValidateODSERecord` returns structured per-record errors (`index`, `field`, `path`, `message`, `code`) so agents or pipelines can flag bad telemetry before writing to a warehouse:

```json
{
  "name": "ValidateODSERecord",
  "arguments": {
    "records": "[{\"timestamp\": \"2024-01-01T12:00:00Z\", \"kWh\": -5.0}]"
  }
}
```

Response:

```json
{
  "valid": false,
  "total": 1,
  "valid_count": 0,
  "invalid_count": 1,
  "errors": [
    {
      "index": 0,
      "field": "error_type",
      "path": "$.error_type",
      "message": "Required field 'error_type' is missing",
      "code": "REQUIRED_FIELD_MISSING"
    }
  ],
  "summary": "0/1 valid, 1 errors: 1x REQUIRED_FIELD_MISSING",
  "level": "schema",
  "odse_version": "0.12.0",
  "schema": "odse.validate_batch"
}
```

---

## 5. Sample Prompts for AI Agents (Cursor, Claude Code, Codex)

Once `odse-mcp` is configured with `ODSE_WORKSPACE` pointing to your data directory, try prompts like:

- **Discovery**:
  > *"Use `ListSupportedOEMs` to check which inverter and meter formats are supported by my installed `odse` package."*
- **Auto-detect + Validate**:
  > *"Convert `enphase.json` to ODS-E using `ConvertToODSE` and verify the output passes `ValidateODSERecord`."*
- **Site Ingestion Normalization**:
  > *"Convert `huawei_kpi.csv` as `huawei` with `asset_id` `inv-site-a-01` and timezone `+02:00`, then validate the resulting records."*
