"""Offline coverage of the optional Eastmoney fallback. No market sessions are touched."""
import contextlib
import io
import json
import sys
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import Mock, patch

import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
from paper_eastmoney_quote import parse_eastmoney
from paper_quote_fetch import fetch_provider, fetch_quotes, main


NOW = datetime.fromisoformat('2026-12-17T09:40:24+08:00')


def payload(code='000001', **extra):
    data = dict(f43=10.03, f44=10.18, f45=9.93, f46=9.97, f47=13204, f48=13204000,
                f51=11, f52=9, f57=code, f58='样本', f59=2, f60=10,
                f86=int(NOW.timestamp()) - 2, f168=0.18)
    for n in range(5):
        data[f'f{19-2*n}'] = round(10.02 - n / 100, 2)
        data[f'f{20-2*n}'] = 7 + n
        data[f'f{39-2*n}'] = round(10.03 + n / 100, 2)
        data[f'f{40-2*n}'] = 20 + n
    return {'rc': 0, 'data': {**data, **extra}}


def response(code, **extra):
    r = Mock(status_code=200)
    r.json.return_value = payload(code, **extra)
    return r


class EastmoneyQuoteTests(unittest.TestCase):
    def test_book_levels_price_limits_source_time_and_units(self):
        row = parse_eastmoney(payload(), '000001', NOW)
        self.assertEqual(row['source'], 'eastmoney.quote')
        self.assertEqual(row['source_time'], '2026-12-17T09:40:22+08:00')
        self.assertEqual(row['age_seconds'], 2)
        self.assertEqual(row['adjust'], 'none')
        self.assertEqual(row['volume_shares'], 1320400)
        self.assertEqual(row['amount_yuan'], 13204000)
        self.assertEqual(row['turnover_pct'], 0.18)
        self.assertEqual(row['reported_limit_candidates'], {'upper': 11, 'lower': 9})
        self.assertEqual(row['bids'][0], {'price': 10.02, 'shares': 700})
        self.assertEqual(row['bids'][4], {'price': 9.98, 'shares': 1100})
        self.assertEqual(row['asks'][0], {'price': 10.03, 'shares': 2000})
        self.assertEqual(row['asks'][4], {'price': 10.07, 'shares': 2400})

    def test_bad_rows_cannot_use_local_time_inferred_limits_or_other_symbols(self):
        bad = [None, {'rc': 1, 'data': payload()['data']}, payload('600036'),
               payload(f86=None), payload(f86=int(NOW.timestamp()) * 1000),
               payload(f86=int(NOW.timestamp()) + 60), payload(f19=10.04), payload(f20=1.123),
               payload(f47=1320400), payload(f51='-'), payload(f52=11), payload(f59=3),
               payload(f40=0), payload(f43=True), payload(f46='nan'), payload(f48=0)]
        for body in bad:
            with self.subTest(body=body), self.assertRaises(ValueError):
                parse_eastmoney(body, '000001', NOW)

    @patch('paper_quote_fetch.time.sleep')
    @patch('paper_quote_fetch.requests.Session')
    def test_cli_fetches_only_requested_provider_and_isolates_invalid_rows(self, session, sleep):
        client = session.return_value.__enter__.return_value
        client.get.side_effect = [response('600036'), response('000001', f86=None), response('920001')]
        with contextlib.redirect_stdout(io.StringIO()) as stdout:
            self.assertEqual(main(['--codes', '600036,000001,920001', '--only-provider', 'eastmoney']), 0)
        batch = json.loads(stdout.getvalue())
        self.assertEqual(batch['schema'], 'paper.quote-batch.v1')
        self.assertFalse(batch['brokerExecutionAllowed'])
        feed, = batch['providers']
        self.assertEqual(feed['provider'], 'eastmoney')
        self.assertEqual([q['code'] for q in feed['data']], ['600036', '920001'])
        self.assertEqual([q['code'] for q in feed['validation_failures']], ['000001'])
        self.assertEqual(feed['effectiveBatchSize'], 1)
        self.assertFalse(client.trust_env)
        self.assertEqual(sleep.call_count, 2)
        for call, secid in zip(client.get.call_args_list, ('1.600036', '0.000001', '0.920001'), strict=True):
            self.assertEqual(call.args[0], 'https://push2.eastmoney.com/api/qt/stock/get')
            self.assertFalse(call.kwargs['allow_redirects'])
            self.assertLessEqual(sum(call.kwargs['timeout']), 1.5)
            self.assertEqual(call.kwargs['params']['secid'], secid)
            self.assertEqual(call.kwargs['params']['fltt'], '2')
            self.assertIn('f86', call.kwargs['params']['fields'].split(','))

    @patch('paper_quote_fetch.requests.Session')
    def test_partial_batch_is_returned_before_router_deadline(self, session):
        client = session.return_value.__enter__.return_value
        elapsed = 0

        def slow(*args, **kwargs):
            nonlocal elapsed
            elapsed = 1.4
            return response('000001')

        client.get.side_effect = slow
        with patch('paper_quote_fetch.time.monotonic', side_effect=lambda: elapsed):
            result = fetch_provider('eastmoney', ['000001', '600036'])
        self.assertEqual(client.get.call_count, 1)
        self.assertEqual([row['code'] for row in result['data']], ['000001'])
        self.assertEqual([row['code'] for row in result['validation_failures']], ['600036'])

    def test_throttling_does_not_request_remaining_symbols_or_retry(self):
        for status in (429, 403, None):
            with self.subTest(status=status), patch('paper_quote_fetch.requests.Session') as session:
                get = session.return_value.__enter__.return_value.get
                if status:
                    get.return_value = Mock(status_code=status, headers={'Retry-After': '480'})
                else:
                    get.side_effect = requests.ConnectionError('RemoteDisconnected')
                batch = fetch_quotes(['000001', '600036'], only_provider='eastmoney')
                result, = batch['providers']
                self.assertEqual(get.call_count, 1)
                self.assertEqual(result.get('httpStatus'), status)
                self.assertEqual(result['retryAfterSec'], 480 if status else 300)
                self.assertEqual(result['data'], [])
                self.assertEqual(len(result['validation_failures']), 2)

    @patch('paper_quote_fetch.requests.Session')
    def test_malformed_response_ends_fetch_without_discarding_prior_quotes(self, session):
        get = session.return_value.__enter__.return_value.get
        bad = Mock(status_code=200)
        bad.json.side_effect = requests.exceptions.JSONDecodeError('not JSON', '<html>', 0)
        get.side_effect = [response('000001'), bad]
        with patch('paper_quote_fetch.time.sleep'):
            result = fetch_provider('eastmoney', ['000001', '600036', '600000'])
        self.assertEqual(get.call_count, 2)
        self.assertEqual([r['code'] for r in result['data']], ['000001'])
        self.assertEqual([r['code'] for r in result['validation_failures']], ['600036', '600000'])


if __name__ == '__main__':
    unittest.main()
