import copy
import json
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
from tdx_history_sync import collect_history, merge_history, validate_snapshot, CHINA, TqError

NOW=datetime(2026,12,1,20,0,tzinfo=CHINA)
STOCK={'code':'000001','name':'fixture'}
def snapshot(): return {'pool_version':3,'stocks':[STOCK], 'count':2,'batch_size':1,'request_id':'test'}
def bars():return {'ErrorId':'0','Date':['20261130','20261201'],'Time':['0','0'],'Open':['10','11'],'High':['12','13'],'Low':['9','10'],'Close':['11','12'],'Volume':['1000','2000'],'Amount':['1.1','2.4']}
class Response:
    def __init__(self,value): self.value=value
    def raise_for_status(self):pass
    def json(self):return self.value
class Session:
    def __init__(self,raw=None,fail=False):self.calls=[];self.raw=raw or bars();self.fail=fail;self.trust_env=True
    def __enter__(self):return self
    def __exit__(self,*a):pass
    def post(self,url,json,timeout):
        self.calls.append((url,copy.deepcopy(json)))
        if self.fail:raise TimeoutError('fixture timeout')
        if json['method']=='refresh_kline':result={'ErrorId':'0','Msg':'ok'}
        else: result={'ErrorId':'0','Value':{c:copy.deepcopy(self.raw) for c in json['params']['stock_list']},'KlineTotal':{c:2 for c in json['params']['stock_list']},'has_more':False}
        return Response({'id':json['id'],'result':result})

class HistoryTests(unittest.TestCase):
    def collect(self,cfg,path,session):return collect_history(cfg,path,session_factory=lambda:session,clock=lambda:NOW)
    def test_daily_only_bounded_calls_units_and_actual_rows(self):
        with tempfile.TemporaryDirectory() as folder:
            s=Session();r=self.collect(snapshot(),Path(folder),s)
            self.assertEqual(r['state'],'synced');self.assertEqual(r['coverage']['ready'],1)
            self.assertEqual([c[1]['method'] for c in s.calls],['refresh_kline','get_market_data'])
            self.assertTrue(all(c[0]=='http://127.0.0.1:17709/' and c[1]['params']['period']=='1d' for c in s.calls))
            cached=json.loads((Path(folder)/'cache/000001.json').read_text(encoding='utf-8'))
            self.assertEqual(cached['count'],2);self.assertEqual(cached['rows'][1]['volume_shares'],2000);self.assertEqual(cached['rows'][1]['amount_yuan'],24000)
            self.assertFalse(s.trust_env);self.assertFalse(cached['history_complete']);self.assertFalse(r['automatic_enabled'])
    def test_repeat_is_idempotent_and_records_revisions_without_duplicating_days(self):
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder);self.collect(snapshot(),path,Session());r=self.collect(snapshot(),path,Session())
            self.assertEqual(r['results'][0]['changes'],{'added':0,'revised':0,'unchanged':2})
            raw=bars();raw['Close'][1]='12.5';r=self.collect(snapshot(),path,Session(raw))
            self.assertEqual(r['results'][0]['changes']['revised'],1);self.assertEqual(r['results'][0]['count'],2)
    def test_invalid_return_and_shrinking_history_preserve_old_cache(self):
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder);self.collect(snapshot(),path,Session());p=path/'cache/000001.json';before=p.read_bytes()
            for raw in [dict(bars(),High=['1','1']),{k:v[-1:] if isinstance(v,list) else v for k,v in bars().items()}]:
                r=self.collect(snapshot(),path,Session(raw));self.assertEqual(r['results'][0]['state'],'failed');self.assertEqual(p.read_bytes(),before)
    def test_timeout_stops_remaining_batches_and_preserves_successful_cache(self):
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder);self.collect(snapshot(),path,Session());before=(path/'cache/000001.json').read_bytes()
            cfg=snapshot();cfg['stocks']=[STOCK,{'code':'600519','name':'second'}]
            s=Session(fail=True);r=self.collect(cfg,path,s)
            self.assertEqual(len(s.calls),1);self.assertEqual(r['coverage']['failed'],2);self.assertEqual((path/'cache/000001.json').read_bytes(),before)
    def test_short_return_is_limited_not_success_even_when_reported_count_is_target(self):
        with tempfile.TemporaryDirectory() as folder:
            raw={k:v[-1:] if isinstance(v,list) else v for k,v in bars().items()};r=self.collect(snapshot(),Path(folder),Session(raw))
            self.assertEqual(r['state'],'partial');self.assertEqual(r['coverage']['ready'],0);self.assertEqual(r['coverage']['limited'],1)
    def test_date_review_reports_missing_without_importing_reference_prices(self):
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder);ref=path/'reference';ref.mkdir();(ref/'000001.csv').write_text('date,close\n2026-11-30,999\n2026-12-01,999\n')
            r=collect_history(snapshot(),path/'runtime',ref,session_factory=Session,clock=lambda:NOW)
            self.assertEqual(r['results'][0]['date_review']['state'],'dates_match')
            cached=json.loads((path/'runtime/cache/000001.json').read_text(encoding='utf-8'));self.assertEqual(cached['rows'][1]['close'],12)
    def test_unsafe_snapshot_is_rejected_before_requests(self):
        for k,v in [('stocks',[STOCK]*51),('stocks',[{'code':'../../x'}]),('count',1001),('batch_size',6),('deadline_seconds',True),('pool_version',False)]:
            cfg=snapshot();cfg[k]=v
            with self.assertRaises(TqError):validate_snapshot(cfg)
    def test_wrong_source_and_regression_cannot_replace_cache(self):
        row={'date':'2026-12-01','open':10,'high':11,'low':9,'close':10,'volume_shares':1,'amount_yuan':10}
        current={'code':'000001','source':'tdx.local.daily','adjust':'none','count':1,'rows':[row],'as_of':'2026-12-01','received_at':NOW.isoformat()}
        wrong={**current,'adjust':'qfq'}
        with self.assertRaises(TqError):merge_history(wrong,current)
        old={**current,'as_of':'2026-11-30'}
        with self.assertRaises(TqError):merge_history(current,old)

if __name__=='__main__':unittest.main()
