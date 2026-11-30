import hashlib
import tempfile
import unittest
from pathlib import Path
from history_backfill import atomic, load, Downloader
from audit_history_backfill import audit


class ArchiveAuditTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name); self.runtime = self.root / 'outputs/live-market-data/history-backfill'
        self.path = self.root / 'outputs/live-market-data/history-archive/daily/sina-none/000001.csv'
        self.path.parent.mkdir(parents=True); self.path.write_text('test-records', encoding='utf-8')
        atomic(self.runtime / 'status.json', {'run_id': 'r', 'state': 'partial', 'actual_end': '2026-11-27'})
        atomic(self.runtime / 'universe.json', {'stocks': [{'code': '000001', 'name': '样本', 'exchange': 'sz'}, {'code': '000002', 'name': '空来源', 'exchange': 'sz'}]})
        atomic(self.runtime / 'receipts/000001.json', {'state': 'downloaded', 'relative_file': 'daily/sina-none/000001.csv',
               'sha256': hashlib.sha256(self.path.read_bytes()).hexdigest(), 'rows': 2, 'years': {'2009': 1, '2026': 1},
               'actual_end': '2026-11-27', 'first_date': '2009-01-05', 'last_date': '2026-11-27', 'start_matches': True,
               'end_matches': True, 'source': 'sina.history.raw', 'volume_unit': 'shares'})

    def test_real_file_hash_and_year_counts_are_verified_without_editing_prices(self):
        before = self.path.read_bytes(); result = audit(self.root)
        self.assertEqual(result['rows'], 2); self.assertEqual(result['stocks_with_verified_files'], 1)
        self.assertEqual(result['failed_stocks'], 1); self.assertEqual(result['integrity_errors'], 0)
        self.assertEqual(result['years'][0]['rows'], 1); self.assertFalse(result['all_years_observed'])
        self.assertFalse(result['backtest_eligible']); self.assertEqual(self.path.read_bytes(), before)

    def test_changed_file_is_excluded_and_reported(self):
        self.path.write_text('changed', encoding='utf-8'); result = audit(self.root)
        self.assertEqual(result['rows'], 0); self.assertEqual(result['integrity_errors'], 1)

    def test_no_final_report_is_published_while_download_is_running(self):
        atomic(self.runtime / 'status.json', {'run_id': 'r', 'state': 'running'})
        with self.assertRaisesRegex(ValueError, '尚未结束'):
            audit(self.root)
        self.assertFalse((self.runtime / 'coverage-report.json').exists())

    def test_year_totals_inconsistent_with_receipt_are_not_counted(self):
        path = self.runtime / 'receipts/000001.json'; row = load(path); row['rows'] = 3; atomic(path, row)
        result = audit(self.root); self.assertEqual(result['rows'], 0); self.assertEqual(result['integrity_errors'], 1)

    def test_nontrading_status_is_verified_separately_and_does_not_add_candle_rows(self):
        dates = ['2009-01-05', '2026-11-27']; atomic(self.runtime / 'calendar.json', {'dates': dates})
        stock = {'code': '000002', 'name': '状态样本', 'exchange': 'sz'}
        status = self.root / 'outputs/live-market-data/history-archive/status/baostock/000002.json'
        atomic(status, {'source': 'baostock.history.raw', 'code': 'sz.000002', 'error_code': '0', 'rows': [{'date': day, 'code': 'sz.000002', 'tradestatus': '0'} for day in dates]})
        downloader = Downloader(self.root); downloader.end = '2026-11-27'; downloader.dates = dates; downloader.one(stock)
        result = audit(self.root); self.assertEqual(result['rows'], 2); self.assertEqual(result['nontrading_stocks'], 1); self.assertEqual(result['failed_stocks'], 0)
        changed = load(status); changed['rows'].pop(); atomic(status, changed)
        result = audit(self.root); self.assertEqual(result['nontrading_stocks'], 0); self.assertEqual(result['integrity_errors'], 1)


if __name__ == '__main__':
    unittest.main()
