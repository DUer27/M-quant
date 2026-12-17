"""Official local HTTP fixtures are synthetic and only saved in temporary folders."""
import copy
import json
import sys
import tempfile
import unittest
import requests
from datetime import datetime
from pathlib import Path

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'tools'))
from tq_local_probe import CHINA, TqError, unpack_response, records, quote_record, bars_record, collect, URL

NOW=datetime(2026,12,1,18,10,tzinfo=CHINA)
STOCK={'code':'000001','name':'fixture'}

def quote():
    return {'ErrorId':'0','Now':'10','LastClose':'9.8','Open':'9.9','Max':'10.1','Min':'9.7','Volume':'123','Amount':'12.3',
            'Buyp':['9.99','0','0','0','0'],'Buyv':['10','0','0','0','0'],'Sellp':['10.01','0','0','0','0'],'Sellv':['20','0','0','0','0']}

def daily():
    return {'ErrorId':'0','Date':['20261201'],'Time':['0'],'Open':['9.9'],'High':['10.1'],'Low':['9.7'],'Close':['10'],'Volume':['12345'],'Amount':['12.3']}

class Response:
    def __init__(self,data):self.data=data
    def raise_for_status(self):pass
    def json(self):return self.data

class Session:
    def __init__(self):self.calls=[];self.closed=False
    def __enter__(self):return self
    def __exit__(self,*args):self.closed=True
    def post(self,url,json,timeout):
        self.calls.append((url,json,timeout));method=json['method']
        if method=='get_stock_info_batch':result={'ErrorId':'0','Value':{'000001.SZ':{'Unit':'100','Name':'fixture'}},'has_more_stock_batch':False}
        elif method=='get_more_info_batch':result={'ErrorId':'0','Value':{'000001.SZ':{'HqDate':'20261201'}}}
        elif method=='get_market_snapshot_batch':result={'ErrorId':'0','Value':{'000001.SZ':quote()}}
        elif json['params']['period']=='1d':result={'ErrorId':'0','Value':{'000001.SZ':daily()},'KlineTotal':{'000001.SZ':5},'has_more':False}
        else:result={'ErrorId':'5','Error':'客户端没有L2权限，无法获取小于日线的数据'}
        return Response({'id':json['id'],'result':result})

def snapshot():
    return {'stocks':[STOCK],'source_revision':1,'pool_version':3,'request_id':'test','minute_count':240,'daily_count':5,'request_timeout_seconds':10,'deadline_seconds':30}

class TqLocalTests(unittest.TestCase):
    def test_outer_rpc_errors_and_id_mismatch_cannot_be_success(self):
        with self.assertRaises(TqError):unpack_response({'id':2,'result':{'ErrorId':'0'}},1)
        with self.assertRaisesRegex(TqError,'不支持'):unpack_response({'id':1,'error':{'code':-32601,'message':'不支持该方法'}},1)
        with self.assertRaises(TqError):unpack_response({'id':1,'result':{}},1)

    def test_l2_denial_is_explicit_permission_state(self):
        with self.assertRaises(TqError) as caught:unpack_response({'id':1,'result':{'ErrorId':'5','Error':'客户端没有L2权限'}},1)
        self.assertTrue(caught.exception.permission_denied)

    def test_unfinished_stock_and_kline_pagination_is_not_complete(self):
        for flag in ['has_more','has_more_stock_batch']:
            with self.assertRaisesRegex(TqError,'分页'):records({'Value':{'000001.SZ':quote()},flag:True})

    def test_missing_quote_refresh_time_stays_date_only_and_zero_depth_is_not_five_levels(self):
        parsed=quote_record(quote(),STOCK,{'Unit':'100'},{'HqDate':'20261201'},NOW.isoformat())
        self.assertIsNone(parsed['source_time']);self.assertEqual(parsed['source_date'],'2026-12-01')
        self.assertEqual(parsed['book_depth'],1);self.assertEqual(parsed['volume_unit'],'lot');self.assertEqual(parsed['amount_unit'],'ten_thousand_yuan')
        self.assertFalse(parsed['strategy_eligible'])

    def test_quote_date_and_clock_come_from_provider_not_receiving_clock(self):
        row=quote();row['RefreshTime']='150000'
        parsed=quote_record(row,STOCK,{}, {'HqDate':'20261130'},NOW.isoformat())
        self.assertEqual(parsed['source_time'],'2026-11-30T15:00:00+08:00')
        with self.assertRaises(TqError):quote_record(row,STOCK,{}, {'HqDate':'20261202'},NOW.isoformat())

    def test_invalid_prices_and_book_arrays_are_rejected(self):
        for key,value in [('Now','nan'),('Min','11'),('Buyp',['10']),('Amount',True)]:
            row=quote();row[key]=value
            with self.assertRaises((ValueError,TqError)):quote_record(row,STOCK,{}, {},NOW.isoformat())

    def test_daily_actual_count_and_units_never_follow_reported_total(self):
        parsed=bars_record(daily(),STOCK,'1d',NOW.isoformat(),5,5)
        self.assertEqual(parsed['count'],1);self.assertEqual(parsed['reported_count'],5)
        self.assertEqual(parsed['rows'][0]['volume_shares'],12345);self.assertEqual(parsed['rows'][0]['amount_yuan'],123000)
        self.assertFalse(parsed['history_complete'])

    def test_array_mismatch_duplicate_conflict_and_invalid_period_time_are_rejected(self):
        row=daily();row['High']=[]
        with self.assertRaises(TqError):bars_record(row,STOCK,'1d',NOW.isoformat(),5)
        row=daily();row={k:v*2 if isinstance(v,list) else v for k,v in row.items()};row['Close'][1]='10.01'
        with self.assertRaisesRegex(TqError,'冲突'):bars_record(row,STOCK,'1d',NOW.isoformat(),5)
        row=daily();row['Time']=['123000']
        with self.assertRaises(TqError):bars_record(row,STOCK,'1m',NOW.isoformat(),240)

    def test_partial_success_only_calls_fixed_local_read_methods_and_disables_filling(self):
        session=Session()
        with tempfile.TemporaryDirectory() as tmp:
            result=collect(snapshot(),Path(tmp),session_factory=lambda:session,clock=lambda:NOW)
            self.assertEqual(result['state'],'partial');self.assertEqual(result['coverage'],{'quotes':1,'minutes':0,'daily':1,'total':1})
            self.assertEqual(result['capabilities']['minute'],'permission_denied')
            self.assertTrue(all(url==URL for url,_,_ in session.calls));self.assertFalse(session.trust_env)
            self.assertEqual(len(session.calls),5);self.assertTrue(session.closed)
            self.assertTrue(all(body['params']['fill_data'] is False for _,body,_ in session.calls if body['method']=='get_market_data'))
            self.assertTrue((Path(tmp)/'last-sample.json').exists());self.assertFalse(result['strategy_eligible'])

    def test_closed_client_records_failure_and_retains_last_valid_observation(self):
        class Closed(Session):
            def post(self,*args,**kwargs):raise ConnectionError('fixture client closed')
        with tempfile.TemporaryDirectory() as tmp:
            collect(snapshot(),Path(tmp),session_factory=Session,clock=lambda:NOW)
            cached=(Path(tmp)/'last-sample.json').read_bytes()
            result=collect(snapshot(),Path(tmp),session_factory=Closed,clock=lambda:NOW)
            self.assertEqual(result['state'],'failed');self.assertEqual(result['coverage']['quotes'],0)
            self.assertEqual(result['failure_kind'],'connection')
            self.assertIn('127.0.0.1:17709',result['error'])
            self.assertIn('启动并登录',result['error'])
            self.assertEqual(set(result['capabilities'].values()),{'unavailable'})
            self.assertEqual(cached,(Path(tmp)/'last-sample.json').read_bytes())

    def test_request_connection_failures_remain_distinct_from_timeouts_and_permissions(self):
        for error,kind in [(requests.ConnectionError('closed'),'connection'),(requests.ConnectTimeout('late'),'timeout')]:
            class Offline(Session):
                def post(self,*args,**kwargs):raise error
            with tempfile.TemporaryDirectory() as tmp:
                result=collect(snapshot(),Path(tmp),session_factory=Offline,clock=lambda:NOW)
                self.assertEqual(result['failure_kind'],kind)
                self.assertEqual(result['state'],'failed')
                self.assertIn('127.0.0.1:17709',result['error'])
                self.assertFalse((Path(tmp)/'last-sample.json').exists())

    def test_healthy_price_and_minute_samples_cannot_mask_a_missing_daily_series(self):
        class WithMinutes(Session):
            def post(self,url,json,timeout):
                response=super().post(url,json,timeout)
                if json['params'].get('period')=='1m':
                    series={**daily(),'Time':['100000']}
                    response.data['result']={'ErrorId':'0','Value':{'000001.SZ':series}}
                if json['params'].get('period')=='1d' and self.missing_daily:
                    response.data['result']={'ErrorId':'0','Value':{}}
                return response
        for missing,state in [(True,'partial'),(False,'sample_available')]:
            with tempfile.TemporaryDirectory() as tmp:
                session=WithMinutes();session.missing_daily=missing
                result=collect(snapshot(),Path(tmp),session_factory=lambda:session,clock=lambda:NOW)
                self.assertEqual(result['state'],state)
                self.assertEqual(result['coverage'],{'quotes':1,'minutes':1,'daily':int(not missing),'total':1})
                self.assertNotIn('error',result)

    def test_source_fields_cannot_redirect_local_requests_or_select_trading_methods(self):
        cfg=snapshot();cfg.update(endpoint='http://example.invalid/',method='order_stock')
        session=Session()
        with tempfile.TemporaryDirectory() as tmp:collect(cfg,Path(tmp),session_factory=lambda:session,clock=lambda:NOW)
        self.assertEqual({url for url,_,_ in session.calls},{URL})
        self.assertNotIn('order_stock',{body['method'] for _,body,_ in session.calls})

    def test_invalid_budgets_and_more_than_three_stocks_fail_before_requests(self):
        for key,value in [('stocks',[STOCK]*4),('minute_count',241),('request_timeout_seconds',0),('deadline_seconds',True)]:
            cfg=snapshot();cfg[key]=value
            with tempfile.TemporaryDirectory() as tmp,self.assertRaises(TqError):collect(cfg,Path(tmp),session_factory=Session)

if __name__=='__main__':unittest.main()
