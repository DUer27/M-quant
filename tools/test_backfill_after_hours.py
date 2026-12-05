import unittest
import tempfile
import json
from pathlib import Path
from unittest.mock import patch

import requests

from backfill_after_hours import PILOT, Runner, normalize, parse_payload, pilot_pass, symbol


class AfterHoursTests(unittest.TestCase):
    def row(self, **changes):
        return {"d": "2026-01-05", "c": "10.25", "v": "9000", "pv": "100", "pa": "1025", **changes}

    def test_explicit_positive_and_zero_preserve_units(self):
        result = normalize([self.row(), self.row(d="2026-01-06", pv="0", pa="0")], "688981", "2026-12-04")
        self.assertEqual(result["coverage"]["positive"], 1)
        self.assertEqual(result["coverage"]["zero"], 1)
        self.assertEqual(result["rows"][0]["volume_shares"], 100)

    def test_null_and_half_missing_pair_are_never_forward_filled(self):
        result = normalize([self.row(), self.row(d="2026-01-06", pv=None), self.row(d="2026-01-07", pa="")], "300750", "2026-12-04")
        self.assertEqual(len(result["rows"]), 1)
        self.assertEqual(result["missing_dates"], ["2026-01-06", "2026-01-07"])

    def test_bad_values_are_quarantined(self):
        for changes in ({"pv": "-1"}, {"pv": "nan"}, {"pv": ".5"}, {"pv": "0"}, {"pa": "9999"}, {"c": "0"}, {"pa": True}):
            with self.subTest(changes=changes):
                result = normalize([self.row(**changes)], "600519", "2026-12-04")
                self.assertEqual(result["rows"], [])
                self.assertEqual(len(result["rejected"]), 1)

    def test_duplicate_and_impossible_dates_fail(self):
        for rows in ([self.row(), self.row()], [self.row(d="2026-02-30")]):
            with self.assertRaises(ValueError):
                normalize(rows, "688981", "2026-12-04")

    def test_local_raw_price_conflict_and_calendar_are_checked(self):
        local = {"2026-01-05": {"close": "11", "volume": "9000"}}
        result = normalize([self.row()], "688981", "2026-12-04", local)
        self.assertEqual(result["comparison"]["conflicting_closes"], 1)
        self.assertFalse(result["rows"])
        self.assertFalse(normalize([self.row()], "688981", "2026-12-04", calendar=set())["rows"])

    def test_different_regular_volume_is_evidence_not_inferred_afterhours(self):
        result = normalize([self.row()], "688981", "2026-12-04", {"2026-01-05": {"close": "10.25", "volume": "9100"}})
        self.assertEqual(result["comparison"]["different_volumes"], 1)
        self.assertEqual(result["rows"][0]["volume_shares"], 100)

    def test_year_and_asof_filter(self):
        result = normalize([self.row(d="2025-12-31"), self.row(), self.row(d="2026-12-07")], "688981", "2026-12-04")
        self.assertEqual(result["source_dates"], ["2026-01-05"])

    def test_real_jsonp_and_bad_payload(self):
        self.assertEqual(len(parse_payload('var x=([{"d":"2026-01-05","pv":null}]);')), 1)
        for text in ("blocked", "var x=[]", 'var x=[12]'):
            with self.assertRaises(ValueError):
                parse_payload(text)

    def test_pilot_requires_all_ten_and_clean_year_coverage(self):
        records = [{"code": code, "status": "ok", "coverage": {"positive": 1, "known": 223, "local_missing_dates": []}, "rejected": []} for code in PILOT]
        self.assertTrue(pilot_pass(records))
        self.assertFalse(pilot_pass(records[:-1]))
        records[0]["rejected"] = [{"date": "2026-01-05"}]
        self.assertFalse(pilot_pass(records))

    def test_exchange_routing_rejects_paths(self):
        self.assertEqual(symbol("920025"), "bj920025")
        with self.assertRaises(ValueError):
            symbol("../foo")


class CollectorTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        config = self.root / "platform/quant-factor-platform/config"
        config.mkdir(parents=True)
        (config / "stock-library.json").write_text(json.dumps({"stocks": [{"code": "688981"}]}))
        self.runtime = self.root / "outputs/live-market-data"
        self.runtime.mkdir(parents=True)
        (self.runtime / "calendar.json").write_text(json.dumps({"dates": ["2026-01-05", "2026-12-03", "2026-12-04"]}))
        self.environment = patch.dict("os.environ", {"M_QUANT_MARKET_DATA_DIR": str(self.runtime)})
        self.environment.start()
        self.runner = Runner(self.root, "2026-12-03", interval=0, workers=1)

    def tearDown(self):
        self.environment.stop()
        self.temporary.cleanup()

    def response(self, status=200, shares=100):
        response = requests.Response()
        response.status_code = status
        response._content = ('var x=' + json.dumps([{"d": "2026-01-05", "c": "10", "v": "9000", "pv": str(shares), "pa": str(shares * 10)}]) + ';').encode()
        return response

    def session(self, response):
        class Session:
            calls = 0
            def get(instance, *args, **kwargs):
                instance.calls += 1
                return response
        session = Session()
        self.runner.thread.session = session
        return session

    def test_save_receipt_raw_evidence_and_reuse_without_second_request(self):
        session = self.session(self.response())
        first = self.runner.fetch("688981")
        self.assertEqual(first["status"], "ok")
        self.assertEqual(first["rows"][0]["volume_shares"], 100)
        self.assertTrue((self.runner.directory / first["raw_file"]).exists())
        self.assertEqual(self.runner.fetch("688981"), first)
        self.assertEqual(session.calls, 1)
        self.assertFalse((self.runtime / "paper-universe").exists())

    def test_429_immediately_opens_circuit_without_retry(self):
        session = self.session(self.response(429))
        self.assertEqual(self.runner.fetch("688981")["status"], "failed")
        self.assertTrue(self.runner.stop.is_set())
        self.assertEqual(self.runner.fetch("300750")["status"], "deferred")
        self.assertEqual(session.calls, 1)

    def test_changed_source_history_cannot_replace_accepted_records(self):
        self.session(self.response())
        self.runner.fetch("688981")
        path = self.runner.directory / "688981.json"
        before = path.read_bytes()
        self.runner.asof = "2026-12-04"
        self.session(self.response(shares=200))
        result = self.runner.fetch("688981")
        self.assertEqual(result["status"], "failed")
        self.assertIn("manual review", result["error"])
        self.assertEqual(path.read_bytes(), before)

    def test_corrupt_cache_fails_visibly_instead_of_overwriting(self):
        (self.runner.directory / "688981.json").write_text("corrupt")
        self.assertEqual(self.runner.fetch("688981")["status"], "failed")
        self.assertEqual((self.runner.directory / "688981.json").read_text(), "corrupt")


if __name__ == "__main__":
    unittest.main()
