"""Behavioral tests for odse-mcp Python scripts and OEM detection."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = ROOT / "scripts"
FIXTURES_DIR = ROOT / "tests" / "fixtures"

sys.path.insert(0, str(SCRIPTS_DIR))
from _odse_common import detect_oem, extract_payload_fields  # noqa: E402


def run_script(script_name: str, args: list[str]) -> tuple[int, dict]:
    """Run a script under scripts/ and return (exit_code, parsed_json_or_raw)."""
    proc = subprocess.run(
        [sys.executable, str(SCRIPTS_DIR / script_name), *args],
        capture_output=True,
        text=True,
        check=False,
    )
    stdout = proc.stdout.strip()
    try:
        body = json.loads(stdout) if stdout else {"_stderr": proc.stderr.strip()}
    except json.JSONDecodeError:
        body = {"_raw_stdout": stdout, "_stderr": proc.stderr.strip()}
    return proc.returncode, body


class TestConvertToODSEBehavioral(unittest.TestCase):
    def test_convert_with_asset_id_and_positive_timezone(self) -> None:
        """Given Huawei CSV, when asset_id and +02:00 timezone are passed, conversion succeeds."""
        payload = (FIXTURES_DIR / "huawei.csv").read_text(encoding="utf-8")
        code, body = run_script(
            "convert_to_odse.py",
            [
                "--payload",
                payload,
                "--source",
                "huawei",
                "--asset-id",
                "inv-01",
                "--timezone",
                "+02:00",
            ],
        )
        self.assertEqual(code, 0, f"Expected exit 0, got {code}: {body}")
        self.assertGreaterEqual(body["count"], 1)
        self.assertEqual(body["source"], "huawei")

    def test_convert_with_negative_timezone_offset(self) -> None:
        """Given Huawei CSV, when negative timezone -05:00 is passed, conversion must succeed."""
        payload = (FIXTURES_DIR / "huawei.csv").read_text(encoding="utf-8")
        code, body = run_script(
            "convert_to_odse.py",
            [
                "--payload",
                payload,
                "--source",
                "huawei",
                "--timezone",
                "-05:00",
            ],
        )
        self.assertEqual(code, 0, f"Expected exit 0, got {code}: {body}")
        self.assertGreaterEqual(body["count"], 1)
        self.assertEqual(body["source"], "huawei")

    def test_convert_missing_payload_file_fails(self) -> None:
        """Given a nonexistent payload_file, convert_to_odse exits 1 with a not-found error."""
        with tempfile.TemporaryDirectory() as tmpdir:
            missing = str(Path(tmpdir) / "does_not_exist.csv")
            code, body = run_script(
                "convert_to_odse.py",
                ["--payload-file", missing, "--source", "huawei"],
            )
            self.assertEqual(code, 1)
            self.assertIn("not found", body.get("error", "").lower())

    def test_convert_unrecognized_payload_fails(self) -> None:
        """Given unknown columns with no source, convert_to_odse exits 1 and lists supported OEMs."""
        code, body = run_script(
            "convert_to_odse.py",
            ["--payload", "foo,bar\n1,2\n"],
        )
        self.assertEqual(code, 1)
        self.assertIn("supported_oems", body)
        self.assertIn("no oem", body.get("error", "").lower())

    def test_convert_ambiguous_payload_fails(self) -> None:
        """Given fields matching multiple OEMs equally, convert_to_odse exits 1 with candidates."""
        ambiguous_json = json.dumps([{"end_at": 1704110400, "PAC": 1200}])
        code, body = run_script("convert_to_odse.py", ["--payload", ambiguous_json])
        self.assertEqual(code, 1)
        self.assertIn("ambiguous", body.get("error", "").lower())
        self.assertGreater(len(body.get("candidates", [])), 1)


class TestOEMDetectionBehavioral(unittest.TestCase):
    def test_csv_with_metadata_banner_row_detects_huawei(self) -> None:
        """Given a CSV with a metadata banner row before the header, Huawei is still detected."""
        csv_with_banner = (
            "# Exported from FusionSolar\n"
            "Time,Active Power(kW),Inverter State\n"
            "2024-01-01 12:00:00,12.0,0\n"
        )
        fields = extract_payload_fields(csv_with_banner)
        candidates = detect_oem(fields, ["huawei", "enphase", "fronius"])
        self.assertEqual(candidates, ["huawei"])

    def test_tsv_payload_auto_detects_huawei(self) -> None:
        """Given tab-separated Huawei telemetry, extract_payload_fields + detect_oem resolve huawei."""
        tsv_payload = "Time\tActive Power(kW)\tInverter State\n2024-01-01 12:00:00\t12.0\t0\n"
        fields = extract_payload_fields(tsv_payload)
        candidates = detect_oem(fields, ["huawei", "enphase", "fronius"])
        self.assertEqual(candidates, ["huawei"])

    def test_generic_field_names_do_not_false_positive(self) -> None:
        """Given generic column names containing 'switch' or 'records', unrelated OEMs do not match."""
        fields = {"timestamp", "switch_state", "records_count", "kW"}
        candidates = detect_oem(fields, ["huawei", "enphase", "solis", "switch"])
        self.assertEqual(candidates, [])


class TestValidateODSEBehavioral(unittest.TestCase):
    def test_validate_empty_level_defaults_to_schema(self) -> None:
        """Given level='', validate_odse defaults to 'schema' and succeeds."""
        records = json.dumps(
            [{"timestamp": "2024-01-01T12:00:00Z", "kWh": 1.0, "error_type": "normal"}]
        )
        code, body = run_script(
            "validate_odse.py",
            ["--records", records, "--level", ""],
        )
        self.assertEqual(code, 0, f"Expected exit 0, got {code}: {body}")
        self.assertTrue(body.get("valid"))
        self.assertEqual(body.get("level"), "schema")

    def test_validate_malformed_json_fails(self) -> None:
        """Given malformed JSON, validate_odse exits 1 with a JSON error."""
        code, body = run_script("validate_odse.py", ["--records", "{not json"])
        self.assertEqual(code, 1)
        self.assertIn("valid json", body.get("error", "").lower())

    def test_validate_non_dict_elements_fail(self) -> None:
        """Given a JSON array containing non-object items, validate_odse exits 1."""
        code, body = run_script("validate_odse.py", ["--records", '[123, "abc"]'])
        self.assertEqual(code, 1)
        self.assertIn("array of records", body.get("error", "").lower())

    def test_validate_empty_array_succeeds(self) -> None:
        """Given an empty JSON array, validate_odse exits 0 with total=0."""
        code, body = run_script("validate_odse.py", ["--records", "[]"])
        self.assertEqual(code, 0, f"Expected exit 0, got {code}: {body}")
        self.assertTrue(body.get("valid"))
        self.assertEqual(body.get("total"), 0)


class TestListOEMsContractBehavioral(unittest.TestCase):
    def test_list_supported_oems_contract(self) -> None:
        """list_oems.py returns a non-empty list of OEM strings and odse_version."""
        code, body = run_script("list_oems.py", [])
        self.assertEqual(code, 0, f"Expected exit 0, got {code}: {body}")
        self.assertIsInstance(body.get("oems"), list)
        self.assertGreater(len(body["oems"]), 0)
        self.assertIsInstance(body.get("odse_version"), str)
        self.assertGreater(len(body["odse_version"]), 0)


class TestDetectAnomaliesBehavioral(unittest.TestCase):
    def test_detect_binary_dropout_on_noon_drop(self) -> None:
        """Given noon-dropout telemetry, detect_anomalies exits 0 and reports binary_dropout critical."""
        code, body = run_script(
            "detect_anomalies.py",
            [
                "--payload-file",
                str(FIXTURES_DIR / "odse_telemetry_drop.csv"),
                "--rated-capacity-kw",
                "5.5",
            ],
        )
        self.assertEqual(code, 0, f"Expected exit 0, got {code}: {body}")
        anomalies = body.get("anomalies")
        self.assertIsInstance(anomalies, list)
        self.assertGreaterEqual(len(anomalies), 1)
        dropout = next((a for a in anomalies if a.get("detector_type") == "binary_dropout"), None)
        self.assertIsNotNone(dropout, f"expected binary_dropout event in {anomalies}")
        self.assertEqual(dropout["severity"], "critical")
        self.assertEqual(body.get("detector"), "PhysicalHeuristicDetector")
        self.assertIsInstance(body.get("odse_version"), str)

    def test_detect_requires_rated_capacity_kw(self) -> None:
        """Given missing rated_capacity_kw, detect_anomalies exits 1 with an error."""
        code, body = run_script(
            "detect_anomalies.py",
            [
                "--payload-file",
                str(FIXTURES_DIR / "odse_telemetry_drop.csv"),
            ],
        )
        self.assertEqual(code, 1)
        self.assertIn("rated_capacity_kw", body.get("error", "").lower())

    def test_detect_reports_missing_irradiance_column(self) -> None:
        """Given a file without poa_irradiance, detect_anomalies exits 1 naming the missing column."""
        code, body = run_script(
            "detect_anomalies.py",
            [
                "--payload-file",
                str(FIXTURES_DIR / "huawei.csv"),
                "--rated-capacity-kw",
                "5.5",
            ],
        )
        self.assertEqual(code, 1)
        err = body.get("error", "").lower()
        self.assertIn("poa_irradiance", err)

    def test_detect_rejects_missing_file(self) -> None:
        """Given a nonexistent payload_file, detect_anomalies exits 1 with not-found."""
        code, body = run_script(
            "detect_anomalies.py",
            [
                "--payload-file",
                str(FIXTURES_DIR / "nonexistent.csv"),
                "--rated-capacity-kw",
                "5.5",
            ],
        )
        self.assertEqual(code, 1)
        self.assertIn("not found", body.get("error", "").lower())

    def test_detect_weather_merge_asof_success(self) -> None:
        """Given telemetry WITHOUT ambient_temperature_c, --weather merge is the only path to success.

        Canary-verified: with the merge disabled, inject_physical_residuals raises
        (missing ambient column) and detection exits 1; the test therefore FAILS.
        """
        code, body = run_script(
            "detect_anomalies.py",
            [
                "--payload-file",
                str(FIXTURES_DIR / "odse_telemetry_noambient.csv"),  # no ambient_temperature_c
                "--rated-capacity-kw",
                "5.5",
                "--weather",
                str(FIXTURES_DIR / "odse_weather_hourly.csv"),
            ],
        )
        self.assertEqual(code, 0, f"Expected exit 0 (weather merge supplies ambient), got {code}: {body}")
        anomalies = body.get("anomalies")
        self.assertIsInstance(anomalies, list)
        dropout = next((a for a in anomalies if a.get("detector_type") == "binary_dropout"), None)
        self.assertIsNotNone(dropout, f"weather-merged telemetry should surface the noon dropout: {anomalies}")
        self.assertEqual(dropout["severity"], "critical")

    def test_detect_weather_malformed_file_rejected(self) -> None:
        """Given a weather file missing required columns, detect_anomalies exits 1."""
        code, body = run_script(
            "detect_anomalies.py",
            [
                "--payload-file",
                str(FIXTURES_DIR / "odse_telemetry_drop.csv"),
                "--rated-capacity-kw",
                "5.5",
                "--weather",
                str(FIXTURES_DIR / "huawei.csv"),  # Time / Active Power(kW) / Inverter State -> no temp
            ],
        )
        self.assertEqual(code, 1)
        err = body.get("error", "").lower()
        self.assertTrue("weather" in err or "temp" in err, f"unexpected error: {err}")

    def test_detect_multi_detector_types_on_multi_event_fixture(self) -> None:
        """Given telemetry with dropout + progressive under-production, >=2 detector types fire."""
        code, body = run_script(
            "detect_anomalies.py",
            [
                "--payload-file",
                str(FIXTURES_DIR / "odse_telemetry_multi_detector.csv"),
                "--rated-capacity-kw",
                "5.5",
            ],
        )
        self.assertEqual(code, 0, f"Expected exit 0, got {code}: {body}")
        anomalies = body.get("anomalies")
        self.assertIsInstance(anomalies, list)
        types = {a.get("detector_type") for a in anomalies}
        self.assertIn("binary_dropout", types)
        self.assertIn("rolling_cusum", types)
        self.assertGreaterEqual(len(anomalies), 2)

    def test_detect_thermal_divergence_with_inverter_temperature(self) -> None:
        """Given sustained inverter vs Faiman divergence, thermal_divergence events are reported."""
        code, body = run_script(
            "detect_anomalies.py",
            [
                "--payload-file",
                str(FIXTURES_DIR / "odse_telemetry_thermal.csv"),
                "--rated-capacity-kw",
                "5.5",
            ],
        )
        self.assertEqual(code, 0, f"Expected exit 0, got {code}: {body}")
        anomalies = body.get("anomalies")
        thermal = [a for a in anomalies if a.get("detector_type") == "thermal_divergence"]
        self.assertGreaterEqual(len(thermal), 3)
        self.assertEqual(thermal[0]["severity"], "warning")

    def test_detect_forwards_detector_tuning_args(self) -> None:
        """Given tau_dropout and k_sigma, detector_params echoes the forwarded values."""
        code, body = run_script(
            "detect_anomalies.py",
            [
                "--payload-file",
                str(FIXTURES_DIR / "odse_telemetry_drop.csv"),
                "--rated-capacity-kw",
                "5.5",
                "--tau-dropout",
                "0.7",
                "--k-sigma",
                "0.9",
            ],
        )
        self.assertEqual(code, 0, f"Expected exit 0, got {code}: {body}")
        params = body.get("detector_params")
        self.assertIsInstance(params, dict)
        self.assertEqual(params.get("tau_dropout"), 0.7)
        self.assertEqual(params.get("k_sigma"), 0.9)
        self.assertEqual(params.get("rated_capacity_kw"), 5.5)
        # Canary-verified: with the forwarding loop disabled, tau_dropout falls back to
        # the detector default (0.50) and k_sigma falls back to 0.5 -> this assertion fails.
        self.assertNotEqual(params.get("tau_dropout"), 0.50)
        self.assertNotEqual(params.get("k_sigma"), 0.5)

    def test_detect_accepts_inline_json_records(self) -> None:
        """Given inline JSON records (no file), detect_anomalies detects the noon dropout."""
        import csv as _csv
        import json as _json

        with open(FIXTURES_DIR / "odse_telemetry_drop.csv", "r", encoding="utf-8") as fh:
            rows = list(_csv.DictReader(fh))
        records = [
            {
                "timestamp": r["timestamp"],
                "kW": float(r["kW"]),
                "poa_irradiance": float(r["poa_irradiance"]),
                "ambient_temperature_c": float(r["ambient_temperature_c"]),
            }
            for r in rows
        ]
        code, body = run_script(
            "detect_anomalies.py",
            [
                "--records",
                _json.dumps(records),
                "--rated-capacity-kw",
                "5.5",
            ],
        )
        self.assertEqual(code, 0, f"Expected exit 0, got {code}: {body}")
        anomalies = body.get("anomalies")
        self.assertIsInstance(anomalies, list)
        dropout = next((a for a in anomalies if a.get("detector_type") == "binary_dropout"), None)
        self.assertIsNotNone(dropout, f"inline records should surface the noon dropout: {anomalies}")
        self.assertEqual(dropout["severity"], "critical")


if __name__ == "__main__":
    unittest.main()
