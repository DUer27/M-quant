"""Offline quote protocol and scheduling checks. Every HTTP response is synthetic."""
import contextlib
import io
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import paper_quote_fetch as worker
from quote_schema import quote_symbol, symbol


def line(provider, ticker):
    if provider == 'sina':
        fields = ['fixture', '10', '10', '10', '11', '9', '9.9', '10.1', '4171745', '41717450']
        fields += ['5193', '9.9'] * 5 + ['5200', '10.1'] * 5
        fields += ['2020-01-01', '10:00:30', '00']
        return 'var hq_str_' + ticker + '="' + ','.join(fields) + '";'
    code = ticker[2:]
    volume = '4171745' if code.startswith(('688', '689')) else '41717'
    fields = ['0'] * 50
    fields[1:7] = ['fixture', code, '10', '10', '10', volume]
    fields[9:29] = ['9.9', '52'] * 5 + ['10.1', '52'] * 5
    fields[30] = '20200101100030'
    fields[33:35] = ['11', '9']
    fields[37:39] = ['4171.745', '0.59']
    fields[47:49] = ['11', '9']
    return 'v_' + ticker + '="' + '~'.join(fields) + '";'


class Response:
    def __init__(self, text='', status=200):
        self.text = text
        self.status_code = status

    def raise_for_status(self):
        if self.status_code != 200:
            raise requests.HTTPError('HTTP ' + str(self.status_code))


class Session:
    def __init__(self, responder):
        self.responder = responder
        self.calls = []

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def get(self, url, **kwargs):
        provider = 'sina' if 'sinajs' in url else 'tencent'
        symbols = url.split('=')[-1].split(',')
        self.calls.append((provider, symbols))
        return self.responder(provider, symbols)


def good(provider, symbols):
    return Response('\n'.join(line(provider, s) for s in symbols))


class QuoteObservation(unittest.TestCase):
    def setUp(self):
        self.session = Session(good)
        for mocked in [patch('paper_quote_fetch.requests.Session', return_value=self.session),
                       patch('paper_quote_fetch.time.sleep')]:
            mocked.start()
            self.addCleanup(mocked.stop)

    def test_board_quote_units_and_minute_separation(self):
        codes = ['688001', '689009', '920001', '600000', '000001', '300001']
        self.assertEqual([quote_symbol(c) for c in codes],
                         ['sh688001', 'sh689009', 'bj920001', 'sh600000', 'sz000001', 'sz300001'])
        with self.assertRaises(ValueError):
            symbol('920001')
        batch = worker.fetch_quotes(codes, sina_batch_size=2, tencent_batch_size=4)
        self.assertIs(batch['brokerExecutionAllowed'], False)
        sina, tencent = batch['providers']
        self.assertEqual([a['count'] for a in sina['attempts']], [2, 2, 2])
        self.assertEqual([a['count'] for a in tencent['attempts']], [4, 2])
        self.assertEqual([r['code'] for r in tencent['data']], codes)
        for i, (a, b) in enumerate(zip(sina['data'], tencent['data'], strict=True)):
            self.assertEqual(a['volume_shares'], 4171745)
            self.assertEqual(b['volume_shares'], 4171745 if i < 2 else 4171700)
            self.assertEqual(a['bids'][0]['shares'], 5193)
            self.assertEqual(b['bids'][0]['shares'], 5200)
            self.assertEqual(a['asks'][0]['shares'], b['asks'][0]['shares'])
            self.assertAlmostEqual(a['amount_yuan'], b['amount_yuan'])
            self.assertEqual(b['reported_limit_candidates']['upper'], '11')
            self.assertEqual(b['turnover_pct'], 0.59)

    def test_invalid_batch_sizes_never_call_network(self):
        for invalid in [True, 0, 201, 50.5, '100']:
            with self.assertRaises(ValueError):
                worker.fetch_quotes(['688001'], sina_batch_size=invalid)
        self.assertFalse(self.session.calls)

    def test_stdin_json_and_codes_have_compatible_schema(self):
        for argv in [['--stdin'], ['--codes', '920001,688001']]:
            with patch('sys.stdin', io.StringIO('["920001","688001"]')), contextlib.redirect_stdout(io.StringIO()) as output:
                self.assertEqual(worker.main(argv), 0)
            result = json.loads(output.getvalue())
            self.assertEqual(result['codes'], ['920001', '688001'])
            self.assertEqual(result['schema'], 'paper.quote-batch.v1')
            self.assertTrue(all(len(s['data']) == 2 for s in result['providers']))

    def test_malformed_rows_and_duplicate_conflicts_are_isolated(self):
        def malformed(provider, tickers):
            first, second, third, fourth, _ = tickers
            return Response('\n'.join([line(provider, first), line(provider, first),
                line(provider, second).replace('fixture,10,', 'fixture,0,'),
                line(provider, third), line(provider, third).replace('fixture', 'other'),
                line(provider, fourth)]))
        self.session.responder = malformed
        result = worker.fetch_provider('sina', ['920001', '688001', '689009', '000001', '000002'])
        self.assertEqual([r['code'] for r in result['data']], ['920001', '000001'])
        self.assertEqual([r['code'] for r in result['validation_failures']], ['688001', '689009', '000002'])

    def test_access_denial_and_rate_limit_stop_the_source_and_report_omitted_codes(self):
        for status in [403, 429]:
            def fail(provider, symbols):
                return good(provider, symbols) if symbols[0] == 'sz000001' else Response(status=status)
            self.session.responder = fail
            result = worker.fetch_provider('sina', ['000001','000002','000003'], batch_size=1)
            self.assertEqual(result['httpStatus'], status)
            self.assertEqual(len(result['attempts']), 2)
            self.assertEqual(result['attempts'][-1]['httpStatus'], status)
            self.assertEqual([r['code'] for r in result['data']], ['000001'])
            self.assertEqual([r['code'] for r in result['validation_failures']], ['000002','000003'])

    def test_network_timeout_does_not_discard_previous_chunk(self):
        def timeout(provider, symbols):
            if symbols[0] == 'sz000001':
                return good(provider, symbols)
            raise requests.Timeout('fixture source timed out')
        self.session.responder = timeout
        result = worker.fetch_provider('sina', ['000001','000002','000003'], batch_size=1)
        self.assertIn('Timeout', result['error'])
        self.assertEqual(len(result['attempts']), 2)
        self.assertEqual(len(result['data']), 1)
        self.assertEqual(len(result['validation_failures']), 2)

    def test_request_too_long_resizes_without_duplicate_rows(self):
        self.session.responder = lambda provider, symbols: Response(status=414) if len(symbols)>50 else good(provider,symbols)
        codes = [f'{i:06d}' for i in range(1, 142)]
        result = worker.fetch_provider('sina', codes)
        self.assertEqual([a['count'] for a in result['attempts']], [100, 50, 50, 41])
        self.assertEqual([r['code'] for r in result['data']], codes)
        self.assertEqual(result['validation_failures'], [])

    def test_truncated_prefix_continues_with_unseen_symbols(self):
        self.session.responder = lambda provider, symbols: good(provider, symbols[:50])
        codes = [f'{i:06d}' for i in range(1, 142)]
        result = worker.fetch_provider('tencent', codes)
        self.assertEqual([a['count'] for a in result['attempts']], [100, 50, 41])
        self.assertEqual(result['effectiveBatchSize'], 50)
        self.assertEqual([r['code'] for r in result['data']], codes)
        self.assertEqual(result['validation_failures'], [])


if __name__ == '__main__':
    unittest.main()
