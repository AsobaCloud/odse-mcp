#!/usr/bin/env python3
"""DetectAnomalies — detect anomalies in ODS-E telemetry via odse.detectors.PhysicalHeuristicDetector.

Uses odse.physics.inject_physical_residuals to enrich telemetry with
t_cell_expected, p_expected, and delta_p_norm before detection.
Supports optional weather merge (backward merge_asof) for ambient_temperature_c.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _odse_common import fail, ok, require_odse  # noqa: E402

# Column candidates mirroring odse.physics.residuals
POWER_CANDIDATES = ("kW", "active_power_kW", "p_mp", "power_kw", "power")
IRRADIANCE_CANDIDATES = ("poa_irradiance", "poa_global", "irradiance", "ghi")
AMBIENT_CANDIDATES = ("ambient_temperature_c", "temp_air", "ambient_temp_c")


def _load_payload(payload: str | None, payload_file: str | None) -> str:
    """Load telemetry text from inline payload or file (resolved against CWD)."""
    if payload_file:
        path = Path(payload_file)
        if not path.is_file():
            fail(f"payload_file not found: {payload_file}")
        return path.read_text(encoding="utf-8")
    if payload is None:
        fail("Telemetry input required: provide 'records' (inline JSON/CSV) or 'payload_file'")
    return payload


def _build_dataframe(text: str):
    """Build a pandas DataFrame from inline JSON or CSV text."""
    import pandas as pd

    text = text.strip()
    if not text:
        fail("Telemetry payload is empty")

    # Try JSON first
    if text[0] in "{[":
        try:
            data = json.loads(text)
            if isinstance(data, list):
                df = pd.DataFrame(data)
            elif isinstance(data, dict):
                df = pd.DataFrame([data])
            else:
                fail(f"Unsupported JSON structure for records: {type(data).__name__}")
        except json.JSONDecodeError as e:
            fail(f"Failed to parse inline records as JSON: {e}")
    else:
        # CSV path
        from io import StringIO

        try:
            df = pd.read_csv(StringIO(text))
        except Exception as e:
            fail(f"Failed to parse telemetry CSV: {e}")

    if df.empty:
        fail("Telemetry DataFrame is empty after parsing")

    return df


def _validate_columns(df) -> None:
    """Validate that required columns exist; fail with actionable candidates."""
    cols = set(df.columns)
    missing = []
    if not any(c in cols for c in POWER_CANDIDATES):
        missing.append(f"power ({'/'.join(POWER_CANDIDATES)})")
    if not any(c in cols for c in IRRADIANCE_CANDIDATES):
        missing.append(f"irradiance ({'/'.join(IRRADIANCE_CANDIDATES)})")
    if not any(c in cols for c in AMBIENT_CANDIDATES):
        missing.append(f"ambient temperature ({'/'.join(AMBIENT_CANDIDATES)})")
    if missing:
        fail(
            "Telemetry is missing required column(s): "
            + "; ".join(missing)
            + ". Ensure your ODS-E DataFrame contains "
            + f"{POWER_CANDIDATES[0]}, {IRRADIANCE_CANDIDATES[0]}, and {AMBIENT_CANDIDATES[0]}"
            + " (or one of the listed aliases)."
        )


def _merge_weather(df, weather_path: str):
    """Merge hourly weather CSV (timestamp,temp) onto telemetry via backward merge_asof."""
    import pandas as pd

    wpath = Path(weather_path)
    if not wpath.is_file():
        fail(f"weather file not found: {weather_path}")

    weather = pd.read_csv(wpath)
    # Normalize weather column names
    rename = {}
    for col in weather.columns:
        c = col.strip().lower()
        if c in ("temp", "temperature", "temp_c", "ambient_temperature_c"):
            rename[col] = "temp"
        if c in ("timestamp", "time", "datetime"):
            rename[col] = "timestamp"
    weather = weather.rename(columns=rename)

    if "timestamp" not in weather.columns or "temp" not in weather.columns:
        fail(
            f"Weather file must contain 'timestamp' and 'temp' columns. "
            f"Found: {list(weather.columns)}"
        )

    weather["timestamp"] = pd.to_datetime(weather["timestamp"], utc=True)
    weather = weather.sort_values("timestamp")

    df["timestamp"] = pd.to_datetime(df["timestamp"], utc=True)
    df = df.sort_values("timestamp")

    merged = pd.merge_asof(df, weather[["timestamp", "temp"]], on="timestamp", direction="backward")
    return merged


def _parse_optional_float(value: str | None) -> float | None:
    """Parse a CLI arg string to float, returning None if empty/absent."""
    if value is None or value == "":
        return None
    try:
        return float(value)
    except ValueError:
        return None


def _parse_optional_int(value: str | None) -> int | None:
    """Parse a CLI arg string to int, returning None if empty/absent."""
    if value is None or value == "":
        return None
    try:
        return int(value)
    except ValueError:
        return None


def main() -> None:
    parser = argparse.ArgumentParser(description="Detect anomalies in ODS-E telemetry")
    parser.add_argument("--records", default=None, help="Inline telemetry (JSON array or CSV text)")
    parser.add_argument("--payload-file", default=None, help="Path to telemetry file")
    parser.add_argument("--rated-capacity-kw", default=None, help="Rated AC capacity in kW (required)")
    parser.add_argument("--tau-dropout", default=None)
    parser.add_argument("--g-min-dropout", default=None)
    parser.add_argument("--tau-thermal", default=None)
    parser.add_argument("--min-consecutive", default=None)
    parser.add_argument("--k-sigma", default=None)
    parser.add_argument("--h-threshold", default=None)
    parser.add_argument("--g-min-cusum", default=None)
    parser.add_argument("--temp-coeff", default=None)
    parser.add_argument("--weather", default=None)
    parser.add_argument("--timezone", default=None)
    args = parser.parse_args()

    # Validate rated_capacity_kw
    if args.rated_capacity_kw in (None, ""):
        fail(
            "rated_capacity_kw is required. "
            "Provide the rated AC capacity in kW (e.g. rated_capacity_kw=5.5) "
            "so inject_physical_residuals and PhysicalHeuristicDetector can normalize output."
        )
    try:
        rated_kw = float(args.rated_capacity_kw)
    except (ValueError, TypeError):
        fail(f"rated_capacity_kw must be a number, got: {args.rated_capacity_kw!r}")
    if rated_kw <= 0:
        fail(f"rated_capacity_kw must be positive, got: {rated_kw}")

    odse, _transform, _validate_batch, version = require_odse()

    # Load and build DataFrame
    text = _load_payload(args.records, args.payload_file)
    df = _build_dataframe(text)

    # Parse timestamps (pd imported below)
    import pandas as pd

    # Weather merge
    if args.weather:
        df = _merge_weather(df, args.weather)
        # After merge, rename temp to ambient_temperature_c if needed
        if "temp" in df.columns and "ambient_temperature_c" not in df.columns:
            df["ambient_temperature_c"] = df["temp"]
            df = df.drop(columns=["temp"])

    # Validate required columns (before timestamp coercion so the error names the real cause)
    _validate_columns(df)

    # Parse timestamps
    if "timestamp" not in df.columns:
        fail("Telemetry DataFrame is missing 'timestamp' column")
    try:
        df["timestamp"] = pd.to_datetime(df["timestamp"], utc=True)
    except Exception as e:
        fail(f"Failed to parse timestamp column: {e}")

    # Inject physical residuals
    from odse.physics import inject_physical_residuals
    from odse.detectors import PhysicalHeuristicDetector

    temp_coeff = _parse_optional_float(args.temp_coeff)
    temp_coeff = temp_coeff if temp_coeff is not None else -0.0035

    try:
        enriched = inject_physical_residuals(df, rated_capacity_kw=rated_kw, temp_coeff=temp_coeff)
    except Exception as e:
        fail(f"inject_physical_residuals failed: {e}", rated_capacity_kw=rated_kw, odse_version=version)
        return

    # Build detector kwargs — forward only explicitly provided args
    detector_kwargs = {"rated_capacity_kw": rated_kw, "temp_coeff": temp_coeff}
    for arg_name, kwarg_name in [
        ("tau_dropout", "tau_dropout"),
        ("g_min_dropout", "g_min_dropout"),
        ("tau_thermal", "tau_thermal"),
        ("min_consecutive", "min_consecutive"),
        ("k_sigma", "k_sigma"),
        ("h_threshold", "h_threshold"),
        ("g_min_cusum", "g_min_cusum"),
    ]:
        val = getattr(args, arg_name, None)
        if val is not None and val != "":
            try:
                if kwarg_name == "min_consecutive":
                    detector_kwargs[kwarg_name] = int(val)
                else:
                    detector_kwargs[kwarg_name] = float(val)
            except (ValueError, TypeError):
                pass

    try:
        detector = PhysicalHeuristicDetector(**detector_kwargs)
        events_df = detector.detect(enriched)
    except Exception as e:
        fail(f"PhysicalHeuristicDetector.detect failed: {e}", odse_version=version)
        return

    # Convert events DataFrame to list of dicts
    import numpy as np

    anomalies = []
    for _, row in events_df.iterrows():
        event = {}
        for col in events_df.columns:
            val = row[col]
            # Convert numpy/pandas scalars to native Python types
            if hasattr(val, "item"):
                val = val.item()
            elif isinstance(val, np.integer):
                val = int(val)
            elif isinstance(val, np.floating):
                val = float(val)
            elif isinstance(val, bytes):
                val = val.decode("utf-8", errors="replace")
            event[col] = val
        anomalies.append(event)

    ok(
        {
            "anomalies": anomalies,
            "count": len(anomalies),
            "rated_capacity_kw": rated_kw,
            "detector": "PhysicalHeuristicDetector",
            "detector_params": detector_kwargs,
            "odse_version": version,
        }
    )


if __name__ == "__main__":
    main()