import gzip
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import audit_sina_flow_history as flow


class TestSinaHistory(unittest.TestCase):
    def test_missing_day_blocks_two_and_five_observations(self):
        days = ['2024-07-15', '2024-07-16', '2024-07-17', '2024-07-18',
                '2024-07-19', '2024-07-22', '2024-07-23']
        members = {day: {'000001'} for day in days}
        records = {day: (True,) for day in days if day != '2024-07-16'}
        rows = list(flow.coverage_rows('000001', days, members, dict.fromkeys(days, '1'), records))
        self.assertEqual([row[0] for row in rows if row[4]], days[1:3])
        self.assertEqual([row[0] for row in rows if row[5]], days[1:6])
        self.assertEqual(rows[1][2], 'missing')
        self.assertEqual(rows[5][-1], '2024-07-16')

    def test_before_membership_and_suspension(self):
        days = list('abcdefg')
        members = {day: {'x'} if day >= 'b' else set() for day in days}
        statuses = {**dict.fromkeys(days, '1'), 'b': '0'}
        records = {day: (True,) for day in days if day > 'b'}
        rows = list(flow.coverage_rows('x', days, members, statuses, records))
        self.assertEqual(rows[0][2], 'suspended')
        self.assertEqual([row[0] for row in rows if row[5]], list('cdef'))
        self.assertEqual(rows[1][-1], 'a')
        self.assertEqual(rows[-1][3], 5)

    def test_invalid_is_distinct_from_missing_and_unknown(self):
        days = list('abcdef')
        members = {day: {'x'} for day in days}
        statuses = {d: '1' for d in days if d != 'd'}
        records = {d: (d != 'c',) for d in days if d != 'b'}
        rows = list(flow.coverage_rows('x', days, members, statuses, records))
        self.assertEqual([row[2] for row in rows], ['valid', 'missing', 'invalid', 'unknown', 'valid', 'valid'])
        self.assertEqual(rows[-1][-1], 'b,c,d')

    def test_input_integrity_and_original_fields(self):
        day = '2024-07-15'
        valid = {'opendate': day, **dict.fromkeys(flow.FIELDS, '-12.3400')}
        bad = {**valid, 'opendate': '2024-07-17', 'r3_net': 'NaN'}
        record = {'source': flow.ENDPOINT + '?daima=sz000001', 'parameters': {'daima': 'sz000001'},
                  'rows': [bad, valid], 'retrievedAt': '2026-12-14T09:00:00Z'}
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'sz000001.json.gz'
            path.write_bytes(gzip.compress(json.dumps(record).encode()))
            item = {'code': '000001', 'file': str(path), 'sha256': flow.sha256(path), 'rawRows': 2}
            calendar = {day, bad['opendate']}
            _, _, records = flow.unpack(item, calendar)
            self.assertEqual(records[day][1], '-12.3400')
            self.assertFalse(records[bad['opendate']][0])
            self.assertNotIn('2024-07-16', records)
            for change in [{'sha256': 'broken'}, {'code': '000002'}, {'rawRows': 100}]:
                with self.assertRaises(ValueError):
                    flow.unpack({**item, **change}, calendar)
            record['rows'] = [valid, valid]
            path.write_bytes(gzip.compress(json.dumps(record).encode()))
            with self.assertRaises(ValueError):
                flow.unpack({**item, 'sha256': flow.sha256(path)}, calendar)


if __name__ == '__main__':
    unittest.main()
