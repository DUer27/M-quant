from datetime import datetime
from pathlib import Path
import sys
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
from paper_intraday_fetch import fetch_minutes, CHINA


class Response:
    def __init__(self, day='2026-12-03', fail=False):
        self.text = 'var x=([{"day":"' + day + ' 10:05:00","open":"10","high":"11","low":"9","close":"10","volume":"1000","amount":"10000"}]);'
        self.day, self.fail = day, fail
    def raise_for_status(self):
        if self.fail:
            raise RuntimeError('http error')
    def json(self):
        return {'data': {'code': '000001', 'trends': [self.day + ' 10:05,10,10,11,9,10,10000,10']}}


class Session:
    def __init__(self, response):
        self.response, self.calls = response, []
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def get(self, url, **kwargs):
        self.calls.append((url, kwargs))
        return self.response


class IntradayFetchTests(unittest.TestCase):
    def test_explicit_providers_units_and_request_bounds(self):
        for provider in ['sina', 'eastmoney']:
            session = Session(Response())
            value = fetch_minutes('000001', provider, session_factory=lambda: session, clock=lambda: datetime(2026, 12, 3, 10, 5, 20, tzinfo=CHINA))
            self.assertEqual(value['source'], provider + '.minute')
            self.assertEqual(value['rows'][0]['volume_shares'], 1000)
            self.assertEqual(value['rows'][0]['amount_yuan'], 10000)
            self.assertFalse(value['closureVerified'])
            self.assertEqual(len(session.calls), 1)
            self.assertEqual(session.calls[0][1]['timeout'], (2, 5))
            self.assertFalse(session.trust_env)

    def test_old_day_wrong_code_and_http_errors_are_not_successes(self):
        for response in [Response('2026-12-02'), Response(fail=True)]:
            session = Session(response)
            with self.assertRaises((ValueError, RuntimeError)):
                fetch_minutes('000001', 'sina', session_factory=lambda: session, clock=lambda: datetime(2026, 12, 3, 10, 5, 20, tzinfo=CHINA))
        with self.assertRaises(ValueError): fetch_minutes('../x', 'sina')
        with self.assertRaises(ValueError): fetch_minutes('000001', 'tdx')


if __name__ == '__main__': unittest.main()
