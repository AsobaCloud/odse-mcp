# Plan: Expose `DetectAnomalies` MCP Tool (`odse-mcp`)

## Context & Goal
Expose a **`DetectAnomalies`** MCP tool in `~/Workbench/odse-mcp` (`@asobacloud/odse-mcp`) that wraps `odse.detectors.PhysicalHeuristicDetector` (with optional `odse.physics.inject_physical_residuals` enrichment) over MCP stdio, matching the existing `ConvertToODSE`, `ValidateODSERecord`, and `ListSupportedOEMs` pattern.

This is the missing operational anomaly-detection layer (SEP-053 Level 2) required before the PowerWF use-case PR and PowerAgentBench-Ops harness.

- **Repo / SoT:** `~/Workbench/odse-mcp` (`AsobaCloud/odse-mcp`)
- **State file (crash-safe resume):** `.issues/detect-anomalies-state.md`
- **Hard constraints:**
  - Follow `AGENTS.md` (create/reference the issue before edits if not already created, follow RED → GREEN behavioral TDD).
  - Do **not** duplicate JSON/exit handling—reuse `ok()` / `fail()` from `scripts/_odse_common.py`.
  - Do **not** modify `odse` itself or break existing tools (`ConvertToODSE`, `ValidateODSERecord`, `ListSupportedOEMs`).

---

## Acceptance Criteria

- **AC-1 (Tool Listing):** `listTools` returns `DetectAnomalies` alongside `ConvertToODSE`, `ValidateODSERecord`, and `ListSupportedOEMs`.
- **AC-2 (Happy Path):** Given a normalized ODS-E telemetry DataFrame (inline JSON `records` or `payload_file`) with `kW`, `poa_irradiance`, `ambient_temperature_c`, and a noon dropout, `DetectAnomalies` returns `anomalies` with ≥1 event where `detector_type == "binary_dropout"` and `severity == "critical"`, and echoes `odse_version` and `detector: "PhysicalHeuristicDetector"`.
- **AC-3 (Parameter Forwarding):** `rated_capacity_kw` is **required**; optional `tau_dropout`, `tau_thermal`, `min_consecutive`, `k_sigma`, `h_threshold`, and `g_min_*` are forwarded to `PhysicalHeuristicDetector` (preserving defaults when omitted).
- **AC-4 (Weather Merge):** Optional `weather` path performs a backward `merge_asof` of hourly `temp` onto telemetry as `ambient_temperature_c` (mirroring `odse detect --weather`) and is documented.
- **AC-5 (Graceful Failure):** Missing or unsupported column names return a clear, actionable `error` naming the expected column candidates (`kW`/`active_power_kW`, `poa_irradiance`/`irradiance`, `ambient_temperature_c`) instead of crashing.
- **AC-6 (Test Coverage):** Behavioral E2E tests in `tests/mcp-server.test.mjs` and `tests/test_odse_scripts_behavioral.py` exercise entry-point → emitted event rows on realistic fixture data (canary tests fail if the expected `binary_dropout` event is not produced).
- **AC-7 (Docs):** `README.md` (`Tools` table + argument block) and `docs/TUTORIAL.md` (incident-triage example) document `DetectAnomalies` in the repo's consistent format.

---

## Execution Phases

### Phase 1: Grounded Source Check & State Init
Read and record exact contracts in `.issues/detect-anomalies-state.md`:
1. `AGENTS.md` (verify issue/PR/commit conventions).
2. `rules/ConvertToODSE.json`, `scripts/convert_to_odse.py`, and `scripts/_odse_common.py` (exact `{{arg}}` interpolation, `ODSE_WORKSPACE` resolution, `ok()`/`fail()` signatures).
3. `src/loader.ts` and `src/runner.ts` (verify auto-discovery and exit-code mapping).
4. Inspect `odse.physics.inject_physical_residuals` and `odse.detectors.PhysicalHeuristicDetector` signatures in the local venv (`odse 0.12.0`).
5. `tests/mcp-server.test.mjs` and `tests/test_odse_scripts_behavioral.py`.

### Phase 2: Issue Creation (if missing)
If no GitHub issue exists yet in `AsobaCloud/odse-mcp`, create/draft:
- Title: `Add DetectAnomalies MCP tool wrapping odse.detectors (SEP-053 Level 2)`
- Body: Diagnosis + AC-1 through AC-7.
Record the issue number in `.issues/detect-anomalies-state.md`.

### Phase 3: Write RED Behavioral Tests First
1. Create realistic fixture `tests/fixtures/odse_telemetry_drop.csv` (noon dropout with `kW`, `poa_irradiance`, `ambient_temperature_c`).
2. Update `tests/mcp-server.test.mjs`:
   - Add `DetectAnomalies` to `REQUIRED_TOOLS` (AC-1).
   - Add E2E happy-path step asserting `anomalies` has `detector_type === "binary_dropout"` and `severity === "critical"` (AC-2).
   - Add negative test for missing `poa_irradiance` asserting clear column-candidate error (AC-5).
3. Update `tests/test_odse_scripts_behavioral.py`:
   - Run `scripts/detect_anomalies.py` directly on the noon-dropout fixture and assert emitted event rows (AC-6).
4. Run tests and confirm they **FAIL** for the expected missing-tool/script reason.

### Phase 4: Implement `rules/DetectAnomalies.json` & `scripts/detect_anomalies.py`
1. Create `rules/DetectAnomalies.json`:
   - `input_schema`: `records` / `payload_file`, required `rated_capacity_kw`, optional `tau_dropout`, `tau_thermal`, `min_consecutive`, `k_sigma`, `h_threshold`, `g_min_*`, `weather`, `timezone`, `timeout`.
   - `execution`: `runtime="python3"`, `script="scripts/detect_anomalies.py"`, `default_timeout=180000`, `max_timeout=600000`.
   - Mirror `{{arg}}` interpolation from `rules/ConvertToODSE.json`.
2. Create `scripts/detect_anomalies.py`:
   - Require `odse[dataframe]` (fail cleanly if missing).
   - Load telemetry (inline JSON string or file resolved against `ODSE_WORKSPACE`).
   - Build `pandas.DataFrame` and validate required columns (`kW`/`active_power_kW`, `poa_irradiance`/`irradiance`, `ambient_temperature_c`) with actionable `fail()` messages listing candidates.
   - If `weather` path is provided, perform backward `merge_asof` of hourly `temp` → `ambient_temperature_c`.
   - Call `inject_physical_residuals(df, rated_capacity_kw=..., temp_coeff=...)`.
   - Instantiate `PhysicalHeuristicDetector` forwarding only explicitly provided optional args (preserving defaults).
   - Call `.detect(df)` and emit `{anomalies: [...], count, rated_capacity_kw, detector: "PhysicalHeuristicDetector", odse_version}` via `_odse_common.ok()`.

### Phase 5: Docs
1. Update `README.md`: add `DetectAnomalies` row to the `Tools` table and a concise argument block.
2. Update `docs/TUTORIAL.md`: add an incident-triage example using `DetectAnomalies` (including `--weather` / `weather` merge usage).

### Phase 6: Verify & Checkpoint
1. Run `npm run build`.
2. Run `npm test`.
3. Run the Python behavioral suite (`pytest tests/test_odse_scripts_behavioral.py`).
4. Verify all AC-1 through AC-7 pass with zero regressions on existing tools.
5. Update `.issues/detect-anomalies-state.md` with exact command outputs and final status.