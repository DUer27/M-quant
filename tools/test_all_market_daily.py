import csv
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from all_market_daily import AllMarketDaily, process_alive
from history_backfill import FIELDS, atomic, load

STOCK = {'code':'000001','name':'测试股票','exchange':'sz','listed_date':'1991-04-03','delisted_date':None,'status':'listed','metadata_source':'szse'}
def row(day):
    return dict(date=day,code='000001',open=10,high=12,low=9,close=11,volume=100,amount=1100,source='sina.history.raw',adjust='none',name='测试股票',security='000001.SZ',volume_unit='shares')


class AllMarketTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.worker=AllMarketDaily(self.temp.name,{'max_workers':1,'source_interval_seconds':.6})
        self.worker.end='2026-11-27';self.worker.dates=['2009-01-05','2026-11-27']

    def test_windows_or_posix_process_probe(self):
        import os
        self.assertTrue(process_alive(os.getpid()));self.assertFalse(process_alive(None));self.assertFalse(process_alive(-1))

    def test_pause_before_work_is_not_overwritten_and_does_not_fetch(self):
        from history_backfill import Paused
        atomic(self.worker.control_path,{'pause':True})
        self.worker.sina=Mock()
        with self.assertRaises(Paused):
            self.worker.one(STOCK)
        self.worker.sina.assert_not_called()

    def test_same_source_shortened_history_is_rejected_and_original_preserved(self):
        path=self.worker.archive/'daily/sina-none/000001.csv';path.parent.mkdir(parents=True)
        with path.open('w',newline='',encoding='utf-8') as stream:
            writer=csv.DictWriter(stream,fieldnames=FIELDS);writer.writeheader();writer.writerows([row('2009-01-05'),row('2026-11-27')])
        before=path.read_bytes()
        with self.assertRaisesRegex(ValueError,'缩短'):
            self.worker.preserve_history(([row('2026-11-27')],'sina-none'),STOCK)
        self.assertEqual(path.read_bytes(),before)

    def test_source_and_volume_units_are_not_merged(self):
        rows,key=self.worker.preserve_history(([row('2026-11-27')],'sina-none'),STOCK)
        self.assertEqual((rows[0]['source'],rows[0]['volume_unit'],key),('sina.history.raw','shares','sina-none'))

    def test_partial_download_is_not_counted_as_latest(self):
        self.worker.sina=Mock(return_value=([row('2009-01-05')],'sina-none'))
        self.worker.tencent=Mock(side_effect=ValueError('测试备用来源失败'))
        result=self.worker.one(STOCK)
        self.assertEqual(result['state'],'stale');self.assertIn('尚未确认',result['reason'])
        self.worker.one(STOCK)
        self.assertEqual(self.worker.sina.call_count,2)

    def test_verified_old_archive_receipt_is_reused_without_network(self):
        self.worker.sina=Mock(return_value=([row('2009-01-05'),row('2026-11-27')],'sina-none'))
        self.assertEqual(self.worker.one(STOCK)['state'],'fresh')
        path=self.worker.runtime/'receipts/000001.json'
        atomic(self.worker.history_runtime/'receipts/000001.json',load(path));path.unlink()
        result=self.worker.one(STOCK)
        self.assertTrue(result['reused']);self.worker.sina.assert_called_once()

    def test_failing_sources_keep_existing_csv(self):
        path=self.worker.archive/'daily/sina-none/000001.csv';path.parent.mkdir(parents=True);path.write_text('keep',encoding='utf-8')
        self.worker.sina=Mock(side_effect=ValueError('来源失败'));self.worker.tencent=Mock(side_effect=ValueError('备用失败'))
        self.worker.sina.__name__='sina';self.worker.tencent.__name__='tencent'
        self.assertEqual(self.worker.one(STOCK)['state'],'failed');self.assertEqual(path.read_text(),'keep')

    def test_missing_exchange_falls_back_and_never_claims_complete(self):
        previous={**STOCK,'code':'920001','exchange':'bj','metadata_source':'bse'}
        atomic(self.worker.history_runtime/'universe.json',{'stocks':[previous]})
        def sources(worker):
            worker.state['source_notes']=[{'source':s,'state':'received','rows':1} for s in ['sse_main','sse_star','szse']]
            return [STOCK,{**STOCK,'code':'600000','exchange':'sh','metadata_source':'sse_main'}]
        with patch('all_market_daily.Downloader.source_tables',sources):
            stocks=self.worker.source_tables()
        self.assertEqual(len(stocks),3);self.assertFalse(self.worker.state['universe_complete']);self.assertEqual(self.worker.state['missing_sources'],['bse'])

    def test_delisted_stocks_do_not_receive_daily_requests(self):
        def sources(worker):
            worker.state['source_notes']=[{'source':s,'state':'received','rows':1} for s in ['sse_main','sse_star','szse','bse']]
            return [STOCK,{**STOCK,'code':'000002','status':'delisted'}]
        with patch('all_market_daily.Downloader.source_tables',sources):
            stocks=self.worker.source_tables()
        self.assertEqual([s['code'] for s in stocks],['000001']);self.assertTrue(self.worker.state['universe_complete'])

if __name__=='__main__':
    unittest.main()
