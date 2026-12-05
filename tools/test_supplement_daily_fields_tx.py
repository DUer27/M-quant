import copy
import gzip
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

from supplement_daily_fields_tx import Runner, SOURCE, csv_bytes, csv_read, fill, provider_rows, validate_rows, verify_unchanged


def bar(**changes):
    return {"date": "2025-01-02", "code": "000001", "open": "10", "close": "11", "high": "12", "low": "9",
            "volume": "100", "amount": "", "turnover": "", "source": "old.qfq", "adjust": "qfq", **changes}


class SupplementTests(unittest.TestCase):
    def test_provider_shares_fraction_convert_to_local_hands_percent(self):
        rows = [bar()]
        candidates = provider_rows([{"date": "2025-01-02", "volume": 10000, "amount": 110000, "turnover": .01}], "test", turnover_fraction=True)
        self.assertEqual(fill(rows, candidates)["amount"], 1)
        self.assertEqual(rows[0]["amount"], "110000")
        self.assertEqual(rows[0]["turnover"], "1")
        self.assertEqual(rows[0]["amount_source"], "test")

    def test_real_zero_and_known_values_are_immutable(self):
        before = [bar(amount="0", turnover="0")]
        rows = copy.deepcopy(before)
        source = provider_rows([bar(volume="10000", amount="999", turnover="9")], "test")
        fill(rows, source)
        self.assertEqual(rows, before)

    def test_legacy_star_tencent_cache_retains_native_shares(self):
        old = bar(code="688063", volume="3770951", source="akshare.stock_zh_a_hist_tx")
        source = provider_rows([{**old, "volume_unit": "shares", "amount": "148778100", "turnover": ".0154"}], "test", turnover_fraction=True)
        rows = [copy.deepcopy(old)]
        self.assertEqual(fill(rows, source)["amount"], 1)
        self.assertEqual(rows[0]["turnover"], "1.54")
        self.assertEqual(rows[0]["volume"], "3770951")

    def test_wrong_volume_and_wrong_date_never_fill(self):
        for other in [bar(volume="123456", amount="999", turnover="9"), bar(date="2025-01-03", volume="10000", amount="999", turnover="9")]:
            rows = [bar()]
            fill(rows, provider_rows([other], "test"))
            self.assertEqual(rows[0]["amount"], "")
            self.assertEqual(rows[0]["turnover"], "")

    def test_invalid_missing_fields_are_not_converted_to_zero(self):
        rows = [bar()]
        fill(rows, provider_rows([bar(volume="10000", amount="NaN", turnover="")], "test"))
        self.assertEqual(rows[0]["amount"], "")
        self.assertEqual(rows[0]["turnover"], "")

    def test_protected_and_known_fields_and_row_count_cannot_change(self):
        original = [bar(amount="100", turnover="1")]
        for field in ["date", "code", "open", "close", "high", "low", "volume", "source", "adjust", "amount", "turnover"]:
            changed = copy.deepcopy(original)
            changed[0][field] = "999"
            with self.assertRaises(ValueError):
                verify_unchanged(original, changed)
        with self.assertRaises(ValueError):
            verify_unchanged(original, original * 2)

    def test_duplicate_dates_and_mixed_security_rejected(self):
        with self.assertRaises(ValueError):
            validate_rows([bar(), bar()], "000001")
        with self.assertRaises(ValueError):
            validate_rows([bar(code="000002")], "000001")
        with self.assertRaises(ValueError):
            provider_rows([bar(), bar()], "test")

    def test_backup_survives_both_write_phases_and_preserves_first_original(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            runner = Runner(root, apply=True)
            raw = runner.raw
            raw.mkdir(parents=True)
            first = bar()
            original = csv_bytes(list(first), [first])
            path = raw / "000001.csv"
            path.write_bytes(original)
            one = [bar(amount="100", amount_source="local")]
            runner.write(path, original, one)
            runner.backup.close()
            runner.backup = None
            second_original = path.read_bytes()
            two = csv_read(second_original)[1]
            two[0]["turnover"] = "1"
            two[0]["turnover_source"] = "network"
            runner.write(path, second_original, two)
            runner.backup.close()
            with zipfile.ZipFile(runner.backup_path) as archive:
                self.assertEqual(archive.read("000001.csv"), original)
                self.assertEqual(archive.namelist(), ["000001.csv"])
            self.assertEqual(csv_read(path.read_bytes())[1][0]["turnover"], "1")

    def test_narrower_retry_reuses_a_verified_broader_source_cache(self):
        with tempfile.TemporaryDirectory() as directory:
            runner = Runner(directory)
            cache = runner.directory / "tencent-cache/000001-2024-01-01-2026-12-04.json.gz"
            cache.parent.mkdir(parents=True)
            rows = [{"date": "2024-01-02", "shares": 10000, "amount": 110000, "turnover": 1, "source": SOURCE},
                    {"date": "2025-01-02", "shares": 10000, "amount": 120000, "turnover": 1.1, "source": SOURCE}]
            cache.write_bytes(gzip.compress(json.dumps({"code": "000001", "source": SOURCE, "rows": rows}).encode()))
            result, reused = runner.fetch({"code": "000001", "start": "2025-01-01", "end": "2025-12-31"})
            self.assertTrue(reused)
            self.assertEqual(result, rows[1:])


if __name__ == "__main__":
    unittest.main()
