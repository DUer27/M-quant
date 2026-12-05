import csv
import gzip
import hashlib
import io
import json
import tempfile
import unittest
from pathlib import Path

from build_unified_paper_history import merge_stock


class UnifiedMergeTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.runtime = self.root / "outputs/live-market-data"
        self.days = {"2025-12-30", "2025-12-31", "2026-01-05", "2026-01-06"}

    def write(self, path, data):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def evidence(self, rows):
        data = json.dumps(rows).encode()
        digest = hashlib.sha256(data).hexdigest()
        folder = self.runtime / "after-hours/2026"
        self.write(folder / "raw/test.gz", gzip.compress(data))
        self.write(folder / "000001.json", json.dumps({"code": "000001", "source": "sina.KC_MarketDataService.getKLineData", "adjust": "none", "raw_file": "raw/test.gz", "raw_sha256": digest}).encode())

    def primary(self, rows):
        data = io.StringIO()
        fields = ["date", "code", "open", "high", "low", "close", "volume", "amount", "turnover_rate_pct", "source", "adjust", "volume_unit"]
        writer = csv.DictWriter(data, fieldnames=fields)
        writer.writeheader()
        for row in rows:
            writer.writerow({"code": "000001", "open": 10, "high": 11, "low": 9, "close": 10, "volume": 10000,
                             "amount": 100000, "turnover_rate_pct": 1.2, "source": "tencent.ifzq.fqkline", "adjust": "none", "volume_unit": "shares", **row})
        self.write(self.runtime / "paper-universe/2026-daily-raw/000001.csv", data.getvalue().encode())

    def raw(self, day, **extra):
        return {"d": day, "o": "10", "h": "11", "l": "9", "c": "10", "v": "10029", "pv": None, "pa": None, **extra}

    def build(self):
        return merge_stock(self.root, {"code": "000001", "name": "测试"}, "2025-12-30", "2026-01-06", self.days)

    def test_keyed_union_preserves_primary_volume_known_fields_and_unknowns(self):
        self.primary([{"date": "2026-01-05"}, {"date": "2026-01-06"}])
        self.evidence([self.raw("2025-12-30"), self.raw("2025-12-31", pv="29", pa="290"), self.raw("2026-01-05", pv="0", pa="0"), self.raw("2026-01-06")])
        before = {p: p.read_bytes() for p in self.runtime.rglob("*") if p.is_file()}
        saved = self.build()
        self.assertEqual(saved["count"], 4)
        self.assertEqual(saved["rows"][2]["volume_shares"], 10000)
        self.assertEqual(saved["rows"][2]["amount"], 100000)
        self.assertEqual(saved["rows"][2]["after_hours_volume_shares"], 0)
        self.assertEqual(saved["rows"][1]["after_hours_volume_shares"], 29)
        self.assertNotIn("afterHoursAmount", saved["rows"][0])
        self.assertEqual(before, {p: p.read_bytes() for p in before})

    def test_conflicting_source_never_changes_primary_or_fills_extras(self):
        self.primary([{"date": "2026-01-05"}, {"date": "2026-01-06"}])
        self.evidence([self.raw("2026-01-05", c="11", pv="100", pa="1100"), self.raw("2026-01-06", v="1000000")])
        saved = self.build()
        self.assertEqual(saved["count"], 2)
        self.assertEqual(len(saved["conflicts"]), 2)
        self.assertEqual(saved["rows"][0]["c"], 10)
        self.assertNotIn("afterHoursAmount", saved["rows"][0])

    def test_duplicate_dates_are_rejected_and_zero_placeholders_do_not_create_bars(self):
        self.primary([{"date": "2026-01-05"}, {"date": "2026-01-06"}])
        self.evidence([self.raw("2025-12-30", v="0"), self.raw("2026-01-05")])
        self.assertEqual(self.build()["count"], 2)
        self.evidence([self.raw("2026-01-05"), self.raw("2026-01-05")])
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            self.build()

    def test_tampered_original_evidence_is_rejected(self):
        self.primary([{"date": "2026-01-05"}, {"date": "2026-01-06"}])
        self.evidence([self.raw("2026-01-05")])
        self.write(self.runtime / "after-hours/2026/raw/test.gz", gzip.compress(b"[]"))
        with self.assertRaisesRegex(ValueError, "hash mismatch"):
            self.build()

    def test_normalized_field_supplement_survives_rebuild_without_replacing_ohlcv(self):
        self.primary([{"date": "2026-01-05", "amount": "", "turnover_rate_pct": ""}, {"date": "2026-01-06"}])
        self.evidence([self.raw("2026-01-05"), self.raw("2026-01-06")])
        patch={"schema":"mquant.history-fields.supplement.v1","code":"000001","adjust":"none","volume_unit":"shares","amount_unit":"yuan","input_sha256":{},
               "rows":[{"d":"2026-01-05","o":10,"h":11,"l":9,"c":10,"volume_shares":10000,"amount":100290,"turnoverRate":1.2,"change_amount":-1,"change_pct":-9.090909,"previous_close":11,"amplitude_pct":18.181818}],"completion":{"completed":True}}
        self.write(self.runtime/'history-field-completion/normalized/000001.json',json.dumps(patch).encode())
        saved=self.build();row=saved['rows'][0]
        self.assertEqual(row['amount'],100290);self.assertEqual(row['turnoverRate'],1.2);self.assertEqual(row['change_amount'],-1)
        self.assertEqual(row['volume_shares'],10000);self.assertEqual(saved['count'],2)
        self.assertEqual(saved['field_completion']['completed'],True)


if __name__ == "__main__":
    unittest.main()
