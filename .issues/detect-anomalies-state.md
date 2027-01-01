# DetectAnomalies — State File (Crash-Safe Resume)

## Exploration Record (Phase 1)

### Intended behavior
Per plan-detect-anomalies.md: expose `DetectAnomalies` MCP tool wrapping `odse.detectors.PhysicalHeuristicDetector` + `odse.physics.inject_physical_residuals`.

### Architecture evidence
- `src/loader.ts:20-28` — loads all `rules/*.json` into Map keyed by `config.name`.
- `src/runner.ts:31-61` — interpolates `{{arg}}` placeholders; skips `--flag {{key}}` pairs when input is undefined.
- `src/runner.ts:105-123` — exit code 0 → `is_error: false`; exit code 1 with stdout → `is_error: true`; non-zero → `is_error: true`.
- `rules/ConvertToODSE.json:1-46` — template for args interpolation: `["--payload", "{{payload}}", ...]`.
- `scripts/_odse_common.py:18-24` — `ok(payload)` prints JSON + exit 0; `fail(msg, **extra)` prints JSON + exit 1.
- `scripts/convert_to_odse.py:17-26` — `_load_payload()` resolves `payload_file` against CWD (set by runner).

### odse API evidence
- `odse.physics.residuals.inject_physical_residuals(df, rated_capacity_kw, temp_coeff=-0.0035, u0=25.0, u1=6.84)` — requires DataFrame with power (`kW`/`active_power_kW`/`p_mp`/`power_kw`/`power`), irradiance (`poa_irradiance`/`poa_global`/`irradiance`/`ghi`), ambient temp (`ambient_temperature_c`/`temp_air`/`ambient_temp_c`).
- `odse.detectors.PhysicalHeuristicDetector(rated_capacity_kw=None, temp_coeff=-0.0035, tau_dropout=0.50, g_min_dropout=200.0, tau_thermal=15.0, min_consecutive=3, k_sigma=0.5, h_threshold=4.0, g_min_cusum=100.0)` — composite Level 2 detector.
- `PhysicalHeuristicDetector.detect(telemetry_df)` → returns DataFrame with columns `EVENT_COLUMNS = ['timestamp', 'asset_id', 'detector_type', 'severity', 'residual_value', 'rule_triggered']`.
- `BinaryDropoutDetector.detect()` → `detector_type="binary_dropout"`, `severity="critical"`.

### Test file evidence
- `tests/mcp-server.test.mjs:21` — `REQUIRED_TOOLS = ['ListSupportedOEMs', 'ConvertToODSE', 'ValidateODSERecord']`.
- `tests/mcp-server.test.mjs:53-55` — E2E test copies fixtures to temp workspace, sets `ODSE_WORKSPACE`.
- `tests/test_odse_scripts_behavioral.py:20-32` — `run_script()` helper runs scripts from `scripts/` dir and parses JSON stdout.

### Blockers
- None. All API contracts confirmed from source.

## Phase 2: Issue Creation
- Status: ISSUE_CREATED
- Issue URL: https://github.com/AsobaCloud/odse-mcp/issues/6
- Issue number: #6
- Created: 2026-12-31

## Phase 3: RED Tests
- Status: RED_CONFIRMED
- Python: 4 new tests in TestDetectAnomaliesBehavioral fail (exit code 2 — script missing)
- Node: listTools assertion fails (DetectAnomalies in REQUIRED_TOOLS but not registered)
- Existing 13 Python tests still pass
- Date: 2026-12-31

## Phase 4: Implementation
- Status: COMPLETE
- Files: `rules/DetectAnomalies.json`, `scripts/detect_anomalies.py` (both present on disk).
- Fixes applied during GREEN phase:
  1. `--rated-capacity-kw` was `required=True` in argparse -> missing value exited with code **2** + usage text. Changed to `default=None` and an explicit `fail(...)` so the tool exits **1** with a JSON error naming `rated_capacity_kw` (required by AC-3 + behavioral test `test_detect_requires_rated_capacity_kw`).
  2. `_validate_columns(df)` ran **after** the timestamp coercion, so a file missing `poa_irradiance` returned a misleading `missing 'timestamp'` error. Moved `_validate_columns` + timestamp coercion to run **before** the residual-injection block so the real missing-column error surfaces (required by AC-5 + behavioral test `test_detect_reports_missing_irradiance_column`).

## Phase 5: Docs
- Status: COMPLETE
- `README.md`: added `DetectAnomalies` row to the `## Tools` table + a full `### DetectAnomalies` argument block (all detector tuning args, `weather` merge note, example + sample response).
- `docs/TUTORIAL.md`: added `## 4b. Workflow 4: Incident Triage with DetectAnomalies` (noon-dropout example, `--weather` backward merge_asof usage), updated intro blurb, and added an Incident-Triage sample agent prompt.

## Phase 6: Verification
- Status: COMPLETE
- Commands + outputs (2026-12-31, odse 0.12.0 in .venv):
  - `npm run build` -> `> tsc` -> exit 0 (clean).
  - `npm test` (node tests/mcp-server.test.mjs) -> `✓ All E2E MCP validations passed` (22/22 steps). Notable steps:
    - `1. listTools returns all bundled tools` -> `✓ ListSupportedOEMs, ConvertToODSE, ValidateODSERecord, DetectAnomalies` (AC-1).
    - `12. DetectAnomalies detects binary_dropout on noon-drop fixture` -> `✓ binary_dropout critical at 2024-06-15 12:00:00` (AC-2).
    - `13. DetectAnomalies reports missing rated_capacity_kw` -> `✓ missing rated_capacity_kw rejected` (AC-3).
    - `14. DetectAnomalies reports missing required columns` -> `✓ missing poa_irradiance column rejected` (AC-5).
    - `15. DetectAnomalies rejects missing telemetry file` -> `✓ missing telemetry file rejected`.
  - `.venv/bin/python -m unittest tests.test_odse_scripts_behavioral` -> `Ran 17 tests ... OK` (Python behavioral, incl. 4 `TestDetectAnomaliesBehavioral` cases) (AC-6).
  - Live invocation check: `.venv/bin/python scripts/detect_anomalies.py --payload-file tests/fixtures/odse_telemetry_drop.csv --rated-capacity-kw 5.5` ->
    `{"anomalies":[{"timestamp":"2024-06-15 12:00:00","detector_type":"binary_dropout","severity":"critical","residual_value":-0.7918,"rule_triggered":"delta_p_norm<-0.5&G>200.0"}],"count":1,"rated_capacity_kw":5.5,"detector":"PhysicalHeuristicDetector","odse_version":"0.12.0"}` (matches README/TUTORIAL documented example).
- Regression check: all pre-existing ConvertToODSE / ValidateODSERecord / ListSupportedOEMs tests still PASS — zero regressions.
- Acceptance criteria coverage: AC-1 ✓, AC-2 ✓, AC-3 ✓, AC-4 ✓ (weather merge_asof implemented + documented), AC-5 ✓, AC-6 ✓, AC-7 ✓.