"""仅在临时目录检查候选资金数据，不修改任何真实记录。"""
import csv
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import audit_incoming_capital_flow as audit


class IntakeTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.file = Path(folder.name) / 'candidate.csv'
        self.day = '2024-07-16'
        self.key = (self.day, '000001')
        self.keys = {self.key: 0}
        self.money = {self.key: 1_000_000.}
        self.good = dict(zip(audit.RAW, [self.day, '000001', self.day + 'T10:30:00Z',
                                        6, 6, 3.5, 3.5, 2.5, 2.5, -1, -1], strict=True))

    def review(self, rows):
        with self.file.open('w', encoding='utf-8-sig', newline='') as out:
            writer = csv.DictWriter(out, fieldnames=audit.RAW)
            writer.writeheader()
            writer.writerows(rows)
        observed = audit.inspect_csv(self.file, self.keys, self.money)
        return audit.summarize(self.keys, *observed)

    def test_ok_does_not_publish(self):
        result, gaps = self.review([self.good])
        self.assertFalse(gaps)
        self.assertEqual(result['usableForNumericReview'], 1)
        self.assertFalse(result['independentEvidenceVerified'])
        self.assertFalse(result['snapshotPublished'])
        self.assertIn('pending_independent_evidence', result['status'])

    def test_full_daily_gap_and_warmup(self):
        self.keys['2024-07-15', '000002'] = 1
        result, gaps = self.review([self.good])
        self.assertEqual(gaps, {('2024-07-15', '000002')})
        self.assertEqual(result['fullyMissingDays'], ['2024-07-15'])
        self.assertEqual(result['missingWarmup'], 1)
        self.assertEqual(result['status'], 'blocked')

    def test_duplicate_distinct_from_missing(self):
        result, gaps = self.review([self.good, self.good])
        self.assertEqual(gaps, {self.key})
        self.assertEqual(result['invalidKeys'], 1)
        self.assertEqual(result['missing'], 0)
        self.assertEqual(result['details']['issues'], {'duplicate_key': 1})

    def test_identity(self):
        result, gaps = self.review([dict(self.good, code='1'), dict(self.good, date='2024-02-31')])
        self.assertEqual(result['details']['issues'], {'invalid_day_or_code': 2})
        self.assertEqual(gaps, {self.key})

    def test_cutoff_and_timezone(self):
        for suffix in ['15:00:00+08:00', '18:30:00+08:00', '07:00:00Z', '10:30:00Z']:
            self.assertIsNone(audit.visibility(self.day, self.day+'T'+suffix))
        for suffix in ['15:00:00', '14:59:59+08:00', '20:00:00+08:00', '10:30:00.000000001Z', '21:00:00+99:00']:
            self.assertIsNotNone(audit.visibility(self.day, self.day+'T'+suffix))
        self.assertEqual(audit.visibility(self.day, '2024-07-17T08:00:00+08:00'), 'after_decision')

    def test_amount_breakdown_and_units(self):
        cases = [('net_amount_main', 60_000, 'main_amount_not_xl_plus_l'),
                 ('net_pct_xl', .035, 'unit_or_denominator:xl'),
                 ('net_pct_l', 102, 'ratio_out_of_range:l'),
                 ('net_amount_s', 'Inf', 'invalid_number:net_amount_s'),
                 ('net_pct_s', '', 'invalid_number:net_pct_s')]
        for field, bad, issue in cases:
            result, gaps = self.review([{**self.good, field: bad}])
            self.assertEqual(gaps, {self.key})
            self.assertIn(issue, result['details']['issues'])

    def test_denominator_comes_from_frozen_market(self):
        self.money[self.key] = 2_000_000.
        result, gaps = self.review([self.good])
        self.assertEqual(gaps, {self.key})
        self.assertEqual(len(result['details']['issues']), 4)

    def test_unsupported_extra_fields(self):
        self.file.write_text(','.join(audit.RAW) + ',future_return_5\n', encoding='utf8')
        with self.assertRaisesRegex(ValueError, 'CSV'):
            audit.inspect_csv(self.file, self.keys, self.money)

    def test_sina_never_becomes_eligible(self):
        result, gaps = audit.summarize(self.keys, {self.key}, set(), {}, sina=True)
        self.assertFalse(gaps)
        self.assertEqual(result['status'], 'blocked')
        self.assertEqual(result['usableForNumericReview'], 0)


if __name__ == '__main__':
    unittest.main()
