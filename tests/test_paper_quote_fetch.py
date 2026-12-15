import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'tools'))
from paper_quote_fetch import fetch_quotes,fetch_provider,retry_after_seconds
from datetime import datetime, timezone

class PaperQuotes(unittest.TestCase):
    def test_cooldown_only_fetches_the_specified_healthy_provider(self):
        with patch('paper_quote_fetch.fetch_provider', return_value={'provider':'tencent','data':[]}) as fetch:
            result=fetch_quotes(['000001'],only_provider='tencent')
            self.assertEqual([x['provider'] for x in result['providers']],['tencent'])
            with self.assertRaises(ValueError):
                fetch_quotes(['000001'],only_provider='other')
            fetch.assert_called_once_with('tencent',['000001'])

    def test_provider_denial_stops_the_batch_and_exposes_retry_after(self):
        with patch('paper_quote_fetch.requests.Session') as session:
            get=session.return_value.__enter__.return_value.get
            get.return_value.status_code=429
            get.return_value.headers={'Retry-After':'480'}
            result=fetch_provider('sina',['000001','000002'],batch_size=1)
            self.assertEqual(get.call_count,1)
            self.assertEqual(result['retryAfterSec'],480)
            self.assertEqual(result['httpStatus'],429)
        now=datetime(2026,12,15,6,tzinfo=timezone.utc)
        self.assertEqual(retry_after_seconds('Tue, 15 Dec 2026 06:10:00 GMT',now),600)
        self.assertEqual(retry_after_seconds(None,now),0)

    def test_invalid_pool_never_requests_network(self):
        with patch('paper_quote_fetch.requests.Session') as session:
            for codes in [[],['000001','000001'],['../../x'],['SIM001'],['680001'],['92001'],['830001'],['511000'],[123],['00000１']]:
                with self.assertRaises(ValueError):fetch_quotes(codes)
            session.assert_not_called()

    def test_each_provider_failure_is_reported_without_synthetic_fallback(self):
        def fake(provider,codes):
            if provider=='sina':raise OSError('offline')
            return {'provider':provider,'data':[{'code':codes[0]}]}
        with patch('paper_quote_fetch.fetch_provider',side_effect=fake):
            r=fetch_quotes(['000001'])
        self.assertEqual(len(r['providers']),2)
        self.assertEqual(r['providers'][0]['data'],[])
        self.assertIn('offline',r['providers'][0]['error'])
        self.assertFalse(r['brokerExecutionAllowed'])

    def test_provider_uses_allowlisted_quote_url_directly_with_timeouts(self):
        class Response:
            text='';encoding=None
            def raise_for_status(self):pass
        class Session:
            trust_env=True
            def __enter__(self):return self
            def __exit__(self,*args):pass
            def get(self,url,**kwargs):
                self.url=url;self.options=kwargs;return Response()
        session=Session()
        with patch('paper_quote_fetch.requests.Session',return_value=session):r=fetch_provider('sina',['000001'])
        self.assertEqual(session.url,'https://hq.sinajs.cn/list=sz000001')
        self.assertFalse(session.trust_env)
        self.assertEqual(session.options['timeout'],(2,4))
        self.assertEqual(r['data'],[])
        self.assertGreaterEqual(len(r['validation_failures']),1)

    def test_pool_limit_is_10000_with_independent_sources(self):
        seen=[]
        def fake(provider,codes):
            seen.append((provider,len(codes)))
            return {'provider':provider,'data':[],'validation_failures':[],'attempts':[]}
        codes=[f'{i:06d}' for i in range(10000)]
        with patch('paper_quote_fetch.fetch_provider',side_effect=fake):result=fetch_quotes(codes)
        self.assertEqual(len(result['codes']),10000)
        self.assertEqual(len(seen),2)
        self.assertTrue(all(size==10000 for _,size in seen))
        with patch('paper_quote_fetch.fetch_provider') as mocked:
            with self.assertRaises(ValueError):fetch_quotes(codes+['300001'])
            mocked.assert_not_called()

    def test_one_provider_splits_501_codes_into_100_code_http_batches(self):
        class Response:
            text='';encoding=None
            def raise_for_status(self):pass
        class Session:
            trust_env=True
            def __init__(self):self.calls=[]
            def __enter__(self):return self
            def __exit__(self,*args):pass
            def get(self,url,**kwargs):self.calls.append((url,kwargs));return Response()
        session=Session();codes=[f'{i:06d}' for i in range(1,502)]
        with patch('paper_quote_fetch.requests.Session',return_value=session), patch('paper_quote_fetch.time.sleep') as sleep:
            result=fetch_provider('sina',codes)
        self.assertEqual(len(session.calls),6)
        self.assertEqual(sleep.call_count,5)
        self.assertEqual(result['attempts'][0]['count'],100)
        self.assertEqual(result['attempts'][-1]['count'],1)
        self.assertEqual(len(result['validation_failures']),501)

if __name__=='__main__':unittest.main()
