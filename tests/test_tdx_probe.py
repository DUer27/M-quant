"""Synthetic fixtures stay in temporary folders; never publish as real行情."""
import copy
import json
import struct
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
from tdx_probe import CHINA, collect, normalize_quote, normalize_minutes, validate_snapshot


NOW = datetime(2026, 12, 1, 10, 2, tzinfo=CHINA)
STOCK = {'code': '000001', 'name': 'test'}
ENDPOINT = {'host': '127.0.0.1', 'port': 7709}


def snapshot():
    return {'source_revision': 1, 'pool_version': 3, 'request_id': 'fixture', 'stocks': [STOCK],
            'endpoints': [ENDPOINT, {'host': '127.0.0.2', 'port': 7709}],
            'socket_timeout_seconds': .2, 'deadline_seconds': 1, 'minute_count': 240}


def quote():
    row = {'market': 0, 'code': '000001', 'price': 10, 'last_close': 9.8, 'open': 9.9, 'high': 10.1, 'low': 9.7,
           'vol': 1234, 'amount': 1234000, 'servertime': '10:01:01.000'}
    for i in range(1, 6):
        row.update({f'bid{i}': 10 - i * .01, f'ask{i}': 10 + i * .01, f'bid_vol{i}': 10, f'ask_vol{i}': 20})
    return row


def bar(label='2026-12-01 10:01'):
    return {'datetime': label, 'open': 10, 'high': 10.1, 'low': 9.9, 'close': 10, 'vol': 100, 'amount': 10000}


class GoodClient:
    def __init__(self, evidence):
        self.evidence = evidence
    def connect(self, host, port, timeout):
        pass
    def quotes(self, stocks):
        return [quote()]
    def minutes(self, code, count):
        return [bar()]
    def disconnect(self):
        pass


class TdxTests(unittest.TestCase):
    def test_quote_time_and_quantity_are_never_fabricated(self):
        parsed = normalize_quote(quote(), STOCK, NOW.isoformat(), ENDPOINT)
        self.assertIsNone(parsed['source_time'])
        self.assertEqual(parsed['source_clock_raw'], '10:01:01.000')
        self.assertEqual(parsed['volume_raw'], 1234)
        self.assertEqual(parsed['bids'][0]['volume_raw'], 10)
        self.assertNotIn('volume_shares', parsed)
        self.assertFalse(parsed['units_verified'])
        self.assertFalse(parsed['strategy_eligible'])

    def test_wrong_market_bad_ohlc_nonfinite_or_crossed_book_is_rejected(self):
        for key, value in [('market', 1), ('price', float('nan')), ('low', 11), ('bid1', 11), ('amount', True)]:
            row = quote(); row[key] = value
            with self.subTest(key=key), self.assertRaises((ValueError, KeyError)):
                normalize_quote(row, STOCK, NOW.isoformat(), ENDPOINT)

    def test_minutes_keep_ohlc_and_native_units_without_closure_promotion(self):
        parsed = normalize_minutes([bar()], STOCK, NOW.isoformat(), ENDPOINT)
        self.assertEqual(parsed['rows'][0]['volume_raw'], 100)
        self.assertEqual(parsed['rows'][0]['high'], 10.1)
        self.assertEqual(parsed['as_of'], '2026-12-01')
        self.assertFalse(parsed['closure_verified'])
        self.assertFalse(parsed['strategy_eligible'])

    def test_out_of_order_duplicates_deduplicate_but_conflicts_are_rejected(self):
        parsed = normalize_minutes([bar('2026-12-01 10:01'), bar('2026-12-01 10:00'), bar('2026-12-01 10:01')], STOCK, NOW.isoformat(), ENDPOINT)
        self.assertEqual(parsed['count'], 2); self.assertTrue(parsed['reordered'])
        conflict = bar(); conflict['close'] = 10.05
        with self.assertRaisesRegex(ValueError, '冲突'):
            normalize_minutes([bar(), conflict], STOCK, NOW.isoformat(), ENDPOINT)

    def test_future_lunch_and_invalid_prices_are_rejected(self):
        for row in [bar('2026-12-01 10:03'), bar('2026-11-30 12:30'), {**bar(), 'high': 9}]:
            with self.assertRaises(ValueError):
                normalize_minutes([row], STOCK, NOW.isoformat(), ENDPOINT)

    def test_only_latest_returned_day_is_selected_and_no_missing_rows_filled(self):
        parsed = normalize_minutes([bar('2026-11-30 15:00'), bar('2026-12-01 09:31'), bar('2026-12-01 10:01')], STOCK, NOW.isoformat(), ENDPOINT)
        self.assertEqual(parsed['count'], 2)
        self.assertEqual(parsed['returned_count'], 3)
        self.assertNotIn('2026-12-01T09:32', str(parsed['rows']))

    def test_bounded_snapshot_rejects_unknown_markets_excessive_stocks_or_deadlines(self):
        for key, value in [('stocks', [STOCK] * 4), ('stocks', [{'code': '999999', 'name': 'bad'}]), ('deadline_seconds', 500), ('minute_count', True), ('endpoints', [ENDPOINT] * 4)]:
            cfg = snapshot(); cfg[key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                validate_snapshot(cfg)

    def test_success_remains_observation_only_and_stops_after_first_valid_endpoint(self):
        with tempfile.TemporaryDirectory() as tmp:
            result = collect(snapshot(), Path(tmp), client_factory=GoodClient, clock=lambda: NOW)
            self.assertEqual(result['state'], 'sample_available')
            self.assertEqual(len(result['attempts']), 1)
            self.assertEqual(result['coverage'], {'quotes': 1, 'minutes': 1, 'total': 1})
            self.assertFalse(result['strategy_eligible'])
            self.assertTrue((Path(tmp) / 'last-sample.json').exists())

    def test_empty_quotes_and_truncated_minute_payloads_never_become_success(self):
        class EmptyClient(GoodClient):
            def quotes(self, stocks):
                return []
            def minutes(self, code, count):
                self.evidence.append({'kind': 'minute', 'body_length': 2, 'body_prefix_hex': '2003'})
                raise struct.error('unpack requires a buffer of 4 bytes')
        with tempfile.TemporaryDirectory() as tmp:
            result = collect(snapshot(), Path(tmp), client_factory=EmptyClient, clock=lambda: NOW)
            self.assertEqual(result['state'], 'failed')
            self.assertEqual(result['coverage']['quotes'], 0)
            self.assertEqual(len(result['attempts']), 2)
            self.assertEqual(result['attempts'][0]['payloads'][0]['body_length'], 2)
            self.assertFalse((Path(tmp) / 'last-sample.json').exists())

    def test_failed_refresh_keeps_last_sample_and_does_not_write_main_cache(self):
        class FailingClient(GoodClient):
            def connect(self, *args):
                raise TimeoutError('fixture timeout')
            def disconnect(self):
                raise ConnectionError('fixture disconnect')
        with tempfile.TemporaryDirectory() as tmp:
            runtime = Path(tmp) / 'tdx'
            collect(snapshot(), runtime, client_factory=GoodClient, clock=lambda: NOW)
            before = (runtime / 'last-sample.json').read_bytes()
            result = collect(snapshot(), runtime, client_factory=FailingClient, clock=lambda: NOW)
            self.assertEqual(result['state'], 'failed')
            self.assertEqual(before, (runtime / 'last-sample.json').read_bytes())
            self.assertIn('disconnect_warning', result['attempts'][0])
            self.assertFalse((Path(tmp) / 'intraday-trial').exists())

    def test_partial_quote_response_and_no_minutes_is_partial_with_explicit_errors(self):
        class PartialClient(GoodClient):
            def minutes(self, code, count):
                return []
        with tempfile.TemporaryDirectory() as tmp:
            result = collect(snapshot(), Path(tmp), client_factory=PartialClient, clock=lambda: NOW)
            self.assertEqual(result['state'], 'partial')
            self.assertEqual(result['coverage']['minutes'], 0)
            self.assertTrue(any(not c['ok'] for a in result['attempts'] for c in a['checks']))

    def test_missing_dependency_is_recorded_and_deadline_stops_attempts(self):
        def missing(evidence):
            raise ModuleNotFoundError('fixture pytdx missing')
        with tempfile.TemporaryDirectory() as tmp:
            result = collect(snapshot(), Path(tmp), client_factory=missing, clock=lambda: NOW)
            self.assertEqual(result['state'], 'failed')
            self.assertEqual(result['attempts'][0]['error_type'], 'ModuleNotFoundError')
        calls = 0
        def timer():
            nonlocal calls
            calls += 1
            return calls * 2
        with tempfile.TemporaryDirectory() as tmp:
            result = collect(snapshot(), Path(tmp), client_factory=GoodClient, clock=lambda: NOW, timer=timer)
            self.assertEqual(result['attempts'], [])
            self.assertEqual(result['state'], 'failed')


if __name__ == '__main__':
    unittest.main()
