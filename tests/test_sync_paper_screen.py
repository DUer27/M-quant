import json
import socket
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import sync_paper_screen as sync


class ScreenSyncTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.addCleanup(socket.setdefaulttimeout, socket.getdefaulttimeout())
        self.root = Path(temp.name)
        self.runtime = self.root / 'outputs/live-market-data'
        self.base = self.runtime / 'paper-screen-sync/csi500'
        self.day = '2025-11-20'
        self.pub = dict(schema='mquant.paper-daily-records.v1', target=self.day, codes={'600000': {}})
        sync.atomic(self.runtime / 'calendar.json', {'dates': [self.day]})
        sync.atomic(self.runtime / 'paper-market/daily-records.json', self.pub)
        sync.atomic(self.root / 'outputs/core-backtest/latest-snapshot.json', {'period': {'end': self.day}})
        self.old = {'snapshotId': 'old'}
        sync.atomic(self.base / 'manifest.json', self.old)
        self.members = [dict(code='sh.'+str(600000+i), updateDate=self.day) for i in range(500)]
        self.record = dict(method='query_zz500_stocks', parameters={'date': self.day}, errorCode='0',
                           retrievedAt=self.day, rows=self.members)
        self.source = SimpleNamespace(query_zz500_stocks=SimpleNamespace(__name__='query_zz500_stocks'),
                                      query_history_k_data_plus=None, logout=lambda: None)

    def run_sync(self, index=None):
        sync.atomic(self.base / 'members' / (self.day+'.json'), self.record)
        with patch.dict(sys.modules, baostock=self.source), patch.multiple(sync, ROOT=self.root, RUNTIME=self.runtime),                 patch.object(sync, 'start_source_worker'), patch.object(sync, 'query', return_value=index):
            sync.main('csi500', self.base)

    def test_bad_or_future_membership_does_not_replace_snapshot(self):
        for change in [{'rows': self.members[:-1]}, {'rows': self.members[:-1]+[self.members[0]]},
                       {'method': 'query_hs300_stocks'},
                       {'rows': self.members[:-1]+[dict(self.members[-1], updateDate='2025-11-21')]}]:
            with self.subTest(key=next(iter(change))):
                original = self.record
                self.record = {**original, **change}
                with self.assertRaises(ValueError):
                    self.run_sync()
                self.assertEqual(sync.read(self.base / 'manifest.json'), self.old)
                self.record = original

    def test_missing_or_wrong_benchmark_keeps_previous_version(self):
        for rows in [[], [dict(date=self.day, code='sz.000905', close='7')]]:
            with self.assertRaisesRegex(ValueError, '基准'):
                self.run_sync(dict(rows=rows))
            self.assertEqual(sync.read(self.base / 'manifest.json'), self.old)

    def test_each_members_trading_state_is_required_and_staging_is_reusable(self):
        prior = '2025-11-19'
        sync.atomic(self.runtime / 'calendar.json', {'dates': [prior, self.day]})
        sync.atomic(self.base / 'members' / (prior+'.json'), dict(self.record, parameters={'date': prior},
                    rows=[dict(m, updateDate=prior) for m in self.members]))
        cache = self.base / 'staging' / self.day
        for member in self.members:
            symbol = member['code']
            def evidence(start):
                return dict(errorCode='0', parameters=dict(code=symbol, start_date=start, end_date=self.day))
            bars = [dict(code=symbol, date=d, adjustflag='3', close='10', isST='0', tradestatus='1')
                    for d in [prior, self.day]]
            stock = dict(security=symbol, start=prior, end=self.day, bars=bars, adjustments=[],
                         evidence=dict(bars=evidence(prior), adjustments=evidence('1990-01-01')))
            sync.atomic(cache / (symbol+'.json'), stock)
        missing = cache / (symbol+'.json')
        sync.atomic(missing, dict(stock, bars=bars[:1]))
        index = dict(rows=[dict(date=d, code='sh.000905', close='5000') for d in [prior, self.day]])
        with self.assertRaisesRegex(ValueError, '缺少1只'):
            self.run_sync(index)
        self.assertFalse(missing.exists())
        self.assertEqual(sync.read(self.base / 'manifest.json'), self.old)
        sync.atomic(missing, stock)
        self.run_sync(index)
        saved = sync.read(self.base / 'manifest.json')
        path = self.base / 'snapshots' / (saved['snapshotId']+'.json')
        self.assertEqual(sync.digest(path.read_bytes()), saved['snapshotId'])
        self.assertEqual(json.loads(path.read_bytes())['universe']['id'], 'csi500')
        self.assertEqual(saved['stocks'], 500)
        self.assertFalse((self.base.parent / 'manifest.json').exists())
