import copy
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import Mock, patch

from history_backfill import Downloader, Paused, atomic, normalize_rows, in_target_lifecycle, nontrading_evidence


STOCK = {'code': '000001', 'name': '测试证券', 'exchange': 'sz',
         'listed_date': '1991-04-03', 'delisted_date': None, 'status': 'listed'}


def bar(day='2009-01-05', **updates):
    return dict(date=day, open=10, high=12, low=9, close=11, volume=100, amount=1100, **updates)


def normalize(rows, source='fixture.raw', unit='shares'):
    return normalize_rows(rows, STOCK, '2009-01-01', '2026-11-27', source, unit)


class NormalizeTests(unittest.TestCase):
    def test_pre2009_delisting_and_future_listing_are_outside_the_target(self):
        self.assertFalse(in_target_lifecycle({**STOCK, 'delisted_date': '2008-12-31'}, '2026-11-27'))
        self.assertFalse(in_target_lifecycle({**STOCK, 'listed_date': '2026-12-01'}, '2026-11-27'))
        self.assertTrue(in_target_lifecycle({**STOCK, 'listed_date': '2018-06-11'}, '2026-11-27'))
        self.assertTrue(in_target_lifecycle({**STOCK, 'delisted_date': '2009-12-29'}, '2026-11-27'))
        self.assertFalse(in_target_lifecycle({**STOCK, 'code': '810011'}, '2026-11-27'))

    def test_identical_prices_on_different_dates_are_retained(self):
        rows = normalize([bar('2009-01-06'), bar('2009-01-05')])
        self.assertEqual([r['date'] for r in rows], ['2009-01-05', '2009-01-06'])

    def test_missing_dates_are_not_forward_filled_or_fabricated(self):
        rows = normalize([bar('2009-01-05'), bar('2009-01-09')])
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[1]['date'], '2009-01-09')

    def test_raw_prices_and_source_units_are_preserved(self):
        for source, unit in [('sina.history.raw', 'shares'), ('tencent.history.raw', 'hands')]:
            row = normalize([bar()], source, unit)[0]
            self.assertEqual((row['source'], row['adjust'], row['volume_unit'], row['volume']), (source, 'none', unit, 100))
            self.assertEqual(row['close'], 11)

    def test_identical_same_day_record_is_counted_once(self):
        self.assertEqual(len(normalize([bar(), bar()])), 1)

    def test_conflicting_same_day_is_rejected(self):
        other = bar(); other['close'] = 10.5
        with self.assertRaisesRegex(ValueError, '冲突'):
            normalize([bar(), other])

    def test_invalid_date_nonfinite_and_invalid_ohlcv_are_rejected(self):
        for key, value in [('date', '2025-02-30'), ('open', 0), ('high', 8), ('low', 13), ('close', float('nan')), ('volume', -1), ('amount', float('inf'))]:
            row = bar(); row[key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                normalize([row])

    def test_unavailable_amount_remains_missing(self):
        row = bar(); row.pop('amount')
        self.assertEqual(normalize([row])[0]['amount'], '')

    def test_future_and_out_of_range_bars_are_excluded(self):
        rows = normalize([bar('2008-12-31'), bar(), bar('2026-12-01')])
        self.assertEqual([row['date'] for row in rows], ['2009-01-05'])

    def test_explicit_quarantine_preserves_valid_rows_without_repairing_zero_bars(self):
        bad = bar('2009-01-06'); bad.update(open=0, high=0, low=0, volume=0)
        quarantine = []
        result = normalize_rows([bar(), bad, bar('2009-01-07')], STOCK, '2009-01-01', '2026-11-27', 'sina.history.raw', 'shares', quarantine)
        self.assertEqual([r['date'] for r in result], ['2009-01-05', '2009-01-07'])
        self.assertEqual(len(quarantine), 1); self.assertEqual(quarantine[0]['raw']['open'], 0)

    def test_conflicts_still_fail_even_when_invalid_bar_quarantine_is_enabled(self):
        other = bar(); other['close'] = 10
        with self.assertRaisesRegex(ValueError, '冲突'):
            normalize_rows([bar(), other], STOCK, '2009-01-01', '2026-11-27', 'sina.history.raw', 'shares', [])


class SinaDecoderCompatibilityTests(unittest.TestCase):
    def download_with_installed_module(self, module_name):
        # AKShare's public function advertises its installed decoder module; the
        # module moved under stock.quote in 1.20.39 without changing this API.
        def stock_zh_a_daily(**kwargs):
            raise AssertionError('The public DataFrame adapter must not replace raw decoding')
        stock_zh_a_daily.__module__ = module_name
        akshare = ModuleType('akshare')
        akshare.__path__ = []
        akshare.stock_zh_a_daily = stock_zh_a_daily
        stock_package = ModuleType('akshare.stock')
        stock_package.__path__ = []
        decoder = SimpleNamespace(eval=lambda source: None,
                                  call=lambda name, encoded: [bar('2009-01-05'), bar('2009-01-09')])
        module = ModuleType(module_name)
        module.py_mini_racer = SimpleNamespace(MiniRacer=lambda: decoder)
        module.hk_js_decode = 'fixture decoder'
        module.zh_sina_a_stock_hist_url = 'https://fixture.invalid/{}/history.js'
        raw = b'var KLC_KL_sz000001="fixture";'
        with tempfile.TemporaryDirectory() as folder:
            downloader = Downloader(folder)
            downloader.end = '2009-01-09'
            downloader.dates = ['2009-01-05', '2009-01-06', '2009-01-09']
            downloader.get = Mock(return_value=SimpleNamespace(text=raw.decode(), content=raw))
            downloader.tencent = Mock(side_effect=ValueError('备用来源未调用'))
            downloader.tencent.__name__ = 'tencent'
            with patch.dict(sys.modules, {'akshare': akshare, 'akshare.stock': stock_package, module_name: module}):
                result = downloader.one(copy.deepcopy(STOCK))
            self.assertEqual(result['state'], 'downloaded', result.get('errors'))
            with (downloader.archive / result['relative_file']).open(encoding='utf-8') as stream:
                import csv
                rows = list(csv.DictReader(stream))
            self.assertEqual([row['date'] for row in rows], ['2009-01-05', '2009-01-09'])
            self.assertEqual([(row['source'], row['adjust'], row['volume_unit']) for row in rows],
                             [('sina.history.raw', 'none', 'shares')] * 2)
            self.assertEqual((downloader.archive / 'raw/sina/000001.txt').read_bytes(), raw)

    def test_sina_download_uses_akshare_12039_relocated_raw_decoder(self):
        self.download_with_installed_module('akshare.stock.quote.stock_zh_a_sina')

    def test_sina_download_still_uses_legacy_installed_raw_decoder(self):
        self.download_with_installed_module('akshare.stock.stock_zh_a_sina')


class ReceiptTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.downloader = Downloader(self.temp.name)
        self.downloader.end = '2026-11-27'
        self.downloader.dates = ['2009-01-05', '2026-11-27']
        self.downloader.sina = Mock(return_value=(normalize([bar(), bar('2026-11-27')]), 'sina-none'))
        self.downloader.sina.__name__ = 'sina'
        self.downloader.tencent = Mock(side_effect=ValueError('未返回行情'))
        self.downloader.tencent.__name__ = 'tencent'

    def test_success_writes_raw_data_and_sha256_receipt_and_reuses_it(self):
        result = self.downloader.one(copy.deepcopy(STOCK))
        path = self.downloader.archive / result['relative_file']
        self.assertEqual(result['sha256'], hashlib.sha256(path.read_bytes()).hexdigest())
        self.assertEqual(result['years'], {'2009': 1, '2026': 1})
        self.assertFalse(result['backtest_eligible'])
        self.assertTrue(self.downloader.one(copy.deepcopy(STOCK))['reused'])
        self.downloader.sina.assert_called_once()

    def test_changed_archive_is_not_reused_and_other_archive_is_preserved(self):
        result = self.downloader.one(copy.deepcopy(STOCK))
        path = self.downloader.archive / result['relative_file']
        path.write_text('changed', encoding='utf-8')
        other = path.parent / '600519.csv'; other.write_text('existing', encoding='utf-8')
        self.assertNotIn('reused', self.downloader.one(copy.deepcopy(STOCK)))
        self.assertEqual(self.downloader.sina.call_count, 2)
        self.assertEqual(other.read_text(encoding='utf-8'), 'existing')

    def test_pause_stops_requests_and_keeps_existing_archives(self):
        atomic(self.downloader.control_path, {'pause': True})
        with self.assertRaises(Paused):
            self.downloader.one(copy.deepcopy(STOCK))
        self.downloader.sina.assert_not_called()
        self.assertEqual(self.downloader.active, {})
        self.assertFalse((self.downloader.runtime / 'receipts/000001.json').exists())

    def test_failed_providers_do_not_replace_existing_csv_with_zeros(self):
        existing = self.downloader.archive / 'daily/sina-none/000001.csv'
        existing.parent.mkdir(parents=True); existing.write_text('keep-me', encoding='utf-8')
        self.downloader.sina.side_effect = ValueError('测试失败')
        result = self.downloader.one(copy.deepcopy(STOCK))
        self.assertEqual(result['state'], 'failed')
        self.assertEqual(len(result['errors']), 2)
        self.assertEqual(existing.read_text(encoding='utf-8'), 'keep-me')

    def test_other_primary_source_is_not_relabelled_or_requeried(self):
        self.downloader.sina.return_value = (normalize([bar('2010-01-04'), bar('2026-11-27')]), 'sina-none')
        original = self.downloader.one(copy.deepcopy(STOCK))
        primary = self.downloader.archive / original['relative_file']; before = primary.read_bytes()
        self.downloader.review_edges = True
        self.downloader.tencent.side_effect = None
        self.downloader.tencent.return_value = (normalize([bar()], 'tencent.history.raw', 'hands'), 'tencent-none')
        result = self.downloader.one(copy.deepcopy(STOCK))
        self.assertFalse(result['coverage_start_matches'])
        self.assertEqual(result['source'], 'fixture.raw')
        # Fixture source is not Sina, so it cannot be relabelled as a Sina supplement.
        self.assertEqual(result['supplements'], [])
        self.assertEqual(primary.read_bytes(), before)
        self.downloader.tencent.assert_not_called()

    def test_sina_prefix_repair_does_not_overwrite_the_primary_archive(self):
        self.downloader.sina.return_value = (normalize([bar('2010-01-04'), bar('2026-11-27')], 'sina.history.raw'), 'sina-none')
        original = self.downloader.one(copy.deepcopy(STOCK))
        primary = self.downloader.archive / original['relative_file']; before = primary.read_bytes()
        self.downloader.review_edges = True
        self.downloader.tencent.side_effect = None
        self.downloader.tencent.return_value = (normalize([bar()], 'tencent.history.raw', 'hands'), 'tencent-none')
        result = self.downloader.one(copy.deepcopy(STOCK))
        self.assertEqual(primary.read_bytes(), before)
        self.assertTrue(result['coverage_start_matches'])
        self.assertEqual(result['supplements'][0]['volume_unit'], 'hands')
        self.assertEqual(result['supplements'][0]['rows'], 1)
        self.assertEqual(result['volume_unit'], 'shares')
        self.downloader.one(copy.deepcopy(STOCK))
        self.downloader.tencent.assert_called_once()

    def test_unavailable_prefix_remains_unresolved_without_filling_dates(self):
        self.downloader.sina.return_value = (normalize([bar('2010-01-04'), bar('2026-11-27')], 'sina.history.raw'), 'sina-none')
        original = self.downloader.one(copy.deepcopy(STOCK))
        primary = self.downloader.archive / original['relative_file']; before = primary.read_bytes()
        self.downloader.review_edges = True
        result = self.downloader.one(copy.deepcopy(STOCK))
        self.assertFalse(result['coverage_start_matches'])
        self.assertEqual(result['supplements'], [])
        self.assertEqual(len(result['edge_review']['errors']), 1)
        self.assertEqual(primary.read_bytes(), before)

    def test_complete_nontrading_evidence_is_status_only_and_never_becomes_candles(self):
        path = self.downloader.archive / 'status/baostock/000001.json'
        atomic(path, {'source': 'baostock.history.raw', 'code': 'sz.000001', 'error_code': '0', 'rows': [{'date': day, 'code': 'sz.000001', 'tradestatus': '0', 'open': '9.00'} for day in self.downloader.dates]})
        result = self.downloader.one(copy.deepcopy(STOCK))
        self.assertEqual(result['state'], 'nontrading'); self.assertEqual(result['rows'], 0)
        self.assertEqual(result['status_records'], 2); self.assertFalse(result['backtest_eligible'])
        self.assertFalse((self.downloader.archive / 'daily/sina-none/000001.csv').exists())
        self.downloader.sina.assert_not_called()

    def test_incomplete_or_trading_status_cannot_be_treated_as_full_period_suspension(self):
        path = self.downloader.archive / 'status/baostock/000001.json'
        value = {'source': 'baostock.history.raw', 'code': 'sz.000001', 'error_code': '0', 'rows': [{'date': '2009-01-05', 'code': 'sz.000001', 'tradestatus': '0'}]}
        atomic(path, value); self.assertIsNone(nontrading_evidence(path, STOCK, self.downloader.end, self.downloader.dates))
        value['rows'].append({'date': '2026-11-27', 'code': 'sz.000001', 'tradestatus': '1'})
        atomic(path, value); self.assertIsNone(nontrading_evidence(path, STOCK, self.downloader.end, self.downloader.dates))


if __name__ == '__main__':
    unittest.main()
