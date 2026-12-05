import json
import unittest
import tempfile
import gzip
import hashlib
from pathlib import Path

from complete_a_share_2026 import SOURCE, independent_gaps, merge_annual, parse_tencent


class DailyCompletionTests(unittest.TestCase):
    def payload(self, key="sz000001", rows=None, basis="day"):
        return "kline_day2026=" + json.dumps({"data": {key: {basis: rows or [self.raw()]}}})

    def raw(self, day="2026-12-04", volume="100", amount="10"):
        return [day, "10", "10.1", "11", "9", volume, {}, "1.25", amount]

    def parse(self, text, code="000001"):
        return parse_tencent(text, code, "test", "2026-12-04", {"2024-01-02", "2026-01-05", "2026-12-03", "2026-12-04", "2026-12-07"})

    def test_provider_units_for_main_star_and_bse(self):
        for code, market, volume in [("000001", "sz", "100"), ("688981", "sh", "10000"), ("920025", "bj", "100")]:
            with self.subTest(code=code):
                row = self.parse(self.payload(market + code, [self.raw(volume=volume)]), code)[0]
                self.assertEqual(row["volume"], 10000)
                self.assertEqual(row["amount"], 100000)
                self.assertEqual(row["turnover_rate_pct"], 1.25)

    def test_wrong_code_adjustment_and_units_fail(self):
        for text in [self.payload("sh600519"), self.payload(basis="qfqday"), self.payload(rows=[self.raw(volume="10000")])]:
            with self.assertRaises(ValueError):
                self.parse(text)

    def test_duplicate_calendar_future_and_ohlc_validation(self):
        for rows in [[self.raw(), self.raw()], [self.raw(day="2026-12-05")], [self.raw(day="2026-12-07")], [["2026-12-04", "10", "12", "11", "9", "100", {}, "1", "10"]]]:
            with self.assertRaises(ValueError):
                self.parse(self.payload(rows=rows))

    def test_extra_older_history_is_retained_without_claiming_five_full_years(self):
        rows = self.parse(self.payload(rows=[self.raw(day="2024-01-02"), self.raw()]))
        self.assertEqual([row["date"] for row in rows], ["2024-01-02", "2026-12-04"])

    def test_fractional_hands_convert_exactly_to_integer_shares(self):
        row = self.parse(self.payload(rows=[self.raw(volume="64827.81", amount="6482.78")]))[0]
        self.assertEqual(row["volume"], 6482781)

    def test_explicit_zero_volume_placeholders_do_not_require_fabricating_a_traded_bar(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            raw = ('var x=' + json.dumps([{"d": "2026-06-08", "v": "100"}, {"d": "2026-06-09", "v": "0"}]) + ';').encode()
            (directory / "evidence.gz").write_bytes(gzip.compress(raw))
            receipt = {"source_dates": ["2026-06-08", "2026-06-09"], "raw_file": "evidence.gz", "raw_sha256": hashlib.sha256(raw).hexdigest()}
            gaps, placeholders = independent_gaps(receipt, directory, set(), "2026-12-04")
            self.assertEqual(gaps, ["2026-06-08"])
            self.assertEqual(placeholders, ["2026-06-09"])

    def test_merge_preserves_existing_ohlcv_known_fields_and_adds_missing_days(self):
        fresh = self.parse(self.payload(rows=[self.raw(day="2026-12-03"), self.raw()]))
        old = [{**fresh[0], "volume": "10001", "amount": "100001", "turnover_rate_pct": "1.2"}]
        before = json.dumps(old)
        merged, count = merge_annual(old, fresh, "000001", "2026-12-04")
        self.assertEqual(json.dumps(old), before)
        self.assertEqual(merged[0], old[0])
        self.assertEqual(count["added"], 1)
        self.assertEqual(merged[-1]["date"], "2026-12-04")

    def test_conflicts_are_rejected_instead_of_rewriting_old_bars(self):
        fresh = self.parse(self.payload())
        for old in [[{**fresh[0], "close": "99"}], [{**fresh[0], "source": "sina.history.raw"}], [{**fresh[0], "adjust": "qfq"}], [{**fresh[0], "volume": "1"}]]:
            with self.assertRaises(ValueError):
                merge_annual(old, fresh, "000001", "2026-12-04")

    def test_known_amount_is_not_overwritten_and_missing_fields_are_filled(self):
        fresh = self.parse(self.payload())
        old = [{**fresh[0], "amount": "", "turnover_rate_pct": ""}]
        merged, counts = merge_annual(old, fresh, "000001", "2026-12-04")
        self.assertEqual(merged[0]["amount"], 100000)
        self.assertEqual(counts["amount_filled"], 1)
        self.assertEqual(counts["turnover_filled"], 1)


if __name__ == "__main__":
    unittest.main()
