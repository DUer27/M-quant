import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch
import requests
import tempfile
import json
import threading
import time
from pathlib import Path
from datetime import datetime
from daily_fetch_policy import DailyFetchPolicy
from unified_daily_update import Http, DailyUpdate, TZ, select_stocks
from intraday_probe import collect


class FetchPolicyTests(unittest.TestCase):
    def policy(self, **extra):
        return DailyFetchPolicy({'max_workers': 3, 'adaptive_workers': {'enabled': True, 'canary_stocks': 10}, **extra})

    def test_live_canary_required_before_expansion(self):
        policy = self.policy()
        for i in range(9):
            self.assertEqual(policy.observe({'state': 'fresh'}, {'requests': i + 1}), 2)
        self.assertEqual(policy.observe({'state': 'fresh'}, {'requests': 10}), 3)
        self.assertEqual(policy.snapshot()['state'], 'expanded')

    def test_cached_receipts_cannot_authorize_more_network_concurrency(self):
        policy = self.policy()
        for _ in range(100):
            policy.observe({'state': 'fresh', 'reused': True}, {'requests': 0})
        self.assertEqual(policy.workers, 2)
        self.assertEqual(policy.checked, 0)

    def test_any_transport_error_reverts_for_the_remainder_of_the_run(self):
        policy = self.policy()
        for _ in range(10):
            policy.observe({'state': 'fresh'}, {'requests': 20})
        self.assertEqual(policy.workers, 3)
        for _ in range(20):
            policy.observe({'state': 'fresh'}, {'requests': 40, 'source_errors': 1})
        self.assertEqual(policy.workers, 2)
        self.assertEqual(policy.snapshot()['state'], 'fallback')

    def test_failed_validation_does_not_count_toward_the_canary(self):
        policy = self.policy()
        for _ in range(20):
            policy.observe({'state': 'stale'}, {'requests': 40})
        self.assertEqual(policy.workers, 2)
        policy.observe({'state': 'fresh', 'provider_errors': ['parse failed']}, {'requests': 40})
        self.assertEqual(policy.checked, 0)

    def test_concurrency_and_interval_stay_bounded(self):
        policy = self.policy(max_workers=100, source_interval_seconds=.1)
        self.assertEqual(policy.requested, 3)
        self.assertEqual(policy.snapshot()['global_interval_seconds'], .6)
        self.assertEqual(self.policy(source_interval_seconds=1).snapshot()['global_interval_seconds'], 1)
        self.assertEqual(self.policy(max_workers=1).workers, 1)

    def test_403_and_429_stop_future_requests(self):
        for status in (403, 429):
            http = Http()
            response = SimpleNamespace(status_code=status, raise_for_status=Mock(side_effect=requests.HTTPError(str(status))))
            session = SimpleNamespace(headers={}, get=Mock(return_value=response))
            with patch('unified_daily_update.requests.Session', return_value=session):
                with self.assertRaises(requests.HTTPError):
                    http.get('https://fixture.invalid')
                with self.assertRaises(RuntimeError):
                    http.get('https://fixture.invalid')
            self.assertEqual(session.get.call_count, 1)
            self.assertTrue(http.metrics()['throttled'])
            self.assertEqual(http.metrics()['source_errors'], 1)

    def test_pause_while_waiting_cannot_issue_another_request(self):
        http = Http(); http.next = 1
        with patch('unified_daily_update.time.monotonic', return_value=0), patch('unified_daily_update.time.sleep', side_effect=lambda _:http.stop.set()), patch('unified_daily_update.requests.Session') as session:
            with self.assertRaises(RuntimeError):
                http.get('https://fixture.invalid')
            session.assert_not_called()
        self.assertEqual(http.requests, 0)

    def test_sealed_automatic_probe_does_not_construct_a_network_session(self):
        factory = Mock(side_effect=AssertionError('must not request a provider'))
        result = collect({'automation_sealed': True}, None, automatic=True, session_factory=factory)
        self.assertEqual(result['requests'], 0)
        factory.assert_not_called()

    def test_priority_changes_order_without_adding_requests_or_dropping_boards(self):
        stocks = [dict(code=f'{prefix}{i:03}', daily=i < 5, priority=1) for prefix in ('600','000','300','688','920') for i in range(20)]
        stocks[19]['priority'] = 0
        result = select_stocks(stocks, 0)
        self.assertEqual(result[0]['code'], stocks[19]['code'])
        self.assertEqual(len(result), len(stocks))
        self.assertEqual(len({s['code'] for s in result}), len(stocks))

    def test_real_scheduler_honors_canary_and_bounds_inflight_work(self):
        self.scheduler_case(False)

    def test_stopped_scheduler_does_not_fabricate_failures_for_unrequested_stocks(self):
        self.scheduler_case(True)

    def scheduler_case(self, stop_early):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            def save(name, value):
                path=root/name;path.parent.mkdir(parents=True,exist_ok=True);path.write_text(json.dumps(value),encoding='utf-8')
            save('platform/quant-factor-platform/config/all-market-data.json',{'enabled':True,'stage_sizes':[0],'refresh_universe':False,'max_workers':3,'adaptive_workers':{'enabled':True,'canary_stocks':10}})
            stocks=[{'code':f'{i:06}','name':'fixture'} for i in range(1,31)]
            save('platform/quant-factor-platform/config/stock-library.json',{'version':1,'stocks':stocks})
            save('outputs/live-market-data/calendar.json',{'dates':['2026-12-04','2026-12-07']})
            updater=DailyUpdate(root,now=datetime(2026,12,4,19,tzinfo=TZ))
            updater.http=SimpleNamespace(requests=60,metrics=lambda:{'requests':60,'source_errors':0})
            lock=threading.Lock();state={'active':0,'max':0,'done':0,'start':[]}
            def one(stock):
                with lock:
                    state['active']+=1;state['max']=max(state['max'],state['active']);state['start'].append((state['active'],state['done']))
                time.sleep(.003)
                with lock:
                    state['active']-=1;state['done']+=1
                    if stop_early and state['done']>=5:updater.stop.set()
                return {**stock,'state':'fresh','data_date':'2026-12-04','rows':1,'reused':False}
            updater.one=one
            updater.publish_paper=lambda results,index:{'stocks':len(results),'state':'fixture'}
            result=updater.run()
            self.assertLessEqual(state['max'],3)
            if stop_early:
                self.assertLess(result['coverage']['processed'],30)
                self.assertEqual(result['coverage']['failed'],0)
                self.assertFalse(result['scope_complete'])
            else:
                self.assertEqual(state['max'],3)
                self.assertTrue(all(done>=10 for active,done in state['start'] if active==3))
                self.assertEqual(result['coverage']['fresh'],30)
                self.assertTrue(result['scope_complete'])


if __name__ == '__main__':
    unittest.main()
