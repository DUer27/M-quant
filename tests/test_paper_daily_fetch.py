import json
from datetime import datetime, timezone, timedelta
from pathlib import Path
import tempfile
import unittest
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
from paper_daily_fetch import normalize_rows, run


class IndependentDailyTests(unittest.TestCase):
    def rows(self):
        return [dict(date=(datetime(2026, 10, 1)+timedelta(days=i)).date().isoformat(), open=10, high=11, low=9, close=10, volume=123400, amount=None) for i in range(40)]

    def test_units_dates_duplicates_and_conflicts(self):
        rows=self.rows()
        result=normalize_rows(list(reversed(rows))+[rows[0]], '2026-12-02')
        self.assertEqual(result[0]['volume_shares'],123400)
        self.assertIsNone(result[0]['amount_yuan'])
        self.assertEqual(len(result),40)
        with self.assertRaisesRegex(ValueError,'冲突'):
            normalize_rows(rows+[{**rows[0],'close':10.5}], '2026-12-02')

    def test_rejects_bad_prices_volume_and_insufficient_past_bars(self):
        for change in [{'high':8},{'volume':1.5},{'volume':float('nan')},{'open':10.001},{'amount':-1}]:
            rows=self.rows();rows[0].update(change)
            with self.assertRaises(ValueError):normalize_rows(rows,'2026-12-02')
        with self.assertRaisesRegex(ValueError,'25根'):
            normalize_rows(self.rows(),'2026-10-20')

    def test_turnover_ratio_is_scaled_once_and_unknown_is_never_zero(self):
        rows = self.rows(); rows[0].update(turnover=.0109, after_hours_volume_shares=500, after_hours_amount_yuan=5000)
        normalized = normalize_rows(rows, '2026-12-03')
        self.assertAlmostEqual(normalized[0]['turnover_rate_pct'], 1.09)
        self.assertEqual(normalized[0]['after_hours_volume_shares'], 500)
        self.assertNotIn('turnover_rate_pct', normalized[1])
        rows[0]['turnover'] = float('inf')
        with self.assertRaises(ValueError): normalize_rows(rows, '2026-12-03')

    def test_explicit_sina_pool_can_exceed_fifty_without_increasing_concurrency(self):
        with tempfile.TemporaryDirectory(prefix='paper-daily-expanded-test-') as temp:
            stocks=[dict(code=f'{i:06}',name=f'fixture{i}') for i in range(1,52)]
            snapshot=dict(request_id='expanded',pool_version=4,stocks=stocks)
            report=run(snapshot,Path(temp),fetch=lambda *args:self.rows(),clock=lambda:datetime(2026,12,3,18,tzinfo=timezone(timedelta(hours=8))))
            self.assertEqual(report['coverage']['ready'],51)
            self.assertEqual(len(list((Path(temp)/'cache').glob('*.json'))),51)
            snapshot['stocks']=[dict(code=f'{i:06}',name='fixture') for i in range(1,152)]
            with self.assertRaises(ValueError):run(snapshot,Path(temp),fetch=lambda *args:self.rows())

    def test_partial_failure_preserves_successful_cache_and_never_writes_tdx(self):
        with tempfile.TemporaryDirectory(prefix='paper-daily-test-') as temp:
            root=Path(temp);runtime=root/'providers/sina/daily-raw'
            old=root/'tdx-history/latest.json';old.parent.mkdir(parents=True);old.write_text('original')
            snapshot=dict(request_id='test',pool_version=4,stocks=[dict(code='000001',name='A'),dict(code='600036',name='B')])
            def fetch(code,*args):
                if code=='600036':raise RuntimeError('offline')
                return self.rows()
            clock=lambda:datetime(2026,12,2,18,tzinfo=timezone(timedelta(hours=8)))
            report=run(snapshot,runtime,fetch=fetch,clock=clock)
            self.assertEqual(report['state'],'partial');self.assertEqual(report['coverage']['ready'],1)
            cache=runtime/'cache/000001.json';before=cache.read_bytes()
            run(snapshot,runtime,fetch=lambda *args:(_ for _ in ()).throw(RuntimeError('offline')),clock=clock)
            self.assertEqual(cache.read_bytes(),before);self.assertEqual(old.read_text(),'original')
            saved=json.loads(cache.read_text());self.assertEqual(saved['source'],'sina.daily.raw');self.assertEqual(saved['adjust'],'none')


if __name__=='__main__':unittest.main()
