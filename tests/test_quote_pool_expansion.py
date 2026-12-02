"""Isolated capacity and failure tests; no fixture is written to production storage."""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import requests

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'tools'))
from intraday_probe import collect
import test_intraday_probe as probe_fixtures


class QuoteExpansion(unittest.TestCase):
    def session(self,fail_second_sina=False):
        owner=probe_fixtures.ParserTests();calls=[]
        class Session:
            def __enter__(self):return self
            def __exit__(self,*args):pass
            def get(self,url,**kwargs):
                tokens=url.split('=',1)[1].split(',');source='sina' if 'sinajs' in url else 'tencent';calls.append((source,len(tokens)))
                if fail_second_sina and source=='sina' and sum(s=='sina' for s,_ in calls)==2:raise requests.ConnectionError('isolated chunk failure')
                response=requests.Response();response.status_code=200
                text=''.join((owner.sina() if source=='sina' else owner.tencent()).replace('sz000001',token).replace('~000001~','~'+token[2:]+'~') for token in tokens)
                response._content=text.encode('gb18030');return response
        return Session,calls

    def test_100_quotes_use_four_50_code_requests_and_no_minute_requests(self):
        factory,calls=self.session();codes=[f'{i:06d}' for i in range(1,101)]
        with tempfile.TemporaryDirectory() as directory,patch('intraday_probe.time.sleep'):
            report=collect({'codes':codes,'minute_codes':[],'minute_audit_codes':[]},directory,session_factory=factory,lane='quote')
            self.assertEqual(calls,[('sina',50),('sina',50),('tencent',50),('tencent',50)])
            self.assertEqual(report['coverage'],{'quotes':100,'minutes':0,'total':100})
            for source in report['rounds'][-1]['checks']:
                self.assertEqual(len(source['data']),100);self.assertEqual(len(source['chunk_results']),2)
                self.assertEqual(len(source['receipt_by_code']),100)
            self.assertEqual(len(list((Path(directory)/'runs'/report['run_id']).glob('*-batch*.txt'))),4)

    def test_one_chunk_failure_retains_other_chunks_and_does_not_claim_complete_source_coverage(self):
        factory,calls=self.session(True);codes=[f'{i:06d}' for i in range(1,101)]
        with tempfile.TemporaryDirectory() as directory,patch('intraday_probe.time.sleep'):
            report=collect({'codes':codes,'minute_codes':[],'minute_audit_codes':[]},directory,session_factory=factory,lane='quote')
            checks=report['rounds'][-1]['checks'];sina=next(c for c in checks if c['source']=='sina');tencent=next(c for c in checks if c['source']=='tencent')
            self.assertEqual(len(sina['data']),50);self.assertEqual(sina['failure_kind'],'network');self.assertTrue(sina['error'])
            self.assertEqual(len(tencent['data']),100);self.assertEqual(len(calls),4)

    def test_quote_and_minute_caps_fail_before_any_network_or_runtime_write(self):
        factory,calls=self.session()
        with tempfile.TemporaryDirectory() as directory:
            for cfg in [{'codes':[f'{i:06d}' for i in range(1,102)]},{'codes':[f'{i:06d}' for i in range(1,52)]}]:
                with self.assertRaises(ValueError):collect(cfg,directory,session_factory=factory)
            self.assertEqual(calls,[]);self.assertEqual(list(Path(directory).iterdir()),[])

if __name__=='__main__':unittest.main()
