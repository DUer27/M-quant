"""所有测试数据只在临时目录，不写入项目输入或回测目录。"""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import sys

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent))
import assemble_three_year_verified_flow as a


class Assembly(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name)
        days = list(pd.bdate_range('2024-04-01', periods=21).strftime('%Y-%m-%d'))
        self.days = days
        codes = [f'{x:06d}' for x in range(1, 82)]
        self.core = dict(warmup=days[0], calendar=days, members={d: codes for d in days[-2:]},
                         bars={}, stocks={}, sources=[])
        self.vals = {}
        rows = []
        for c in codes:
            self.core['stocks'][c] = {'adjustments': [
                dict(dividOperateDate=days[-2], availableAt=days[-2]+'T09:00:00+08:00', backAdjustFactor=2)]}
            for i, d in enumerate(days):
                factor = 1 if i < 19 else 2
                self.core['bars'][d, c] = dict(open=10/factor, low=9/factor, high=12/factor, close=11/factor,
                                             volume=100000*factor, amount=1000000, adjustflag='3', tradestatus='1')
                self.vals[d, c] = (234, 3.5, d, d)
                if i >= 15:
                    rows.append([d, c, d+'T18:00:00+08:00', 6, 6, 2, 2, 4, 4, -3, -3])
        self.df = pd.DataFrame(rows, columns=a.RAW)

    def write(self, **changes):
        data = self.folder / 'flow.csv'
        self.df.to_csv(data, index=False)
        doc = dict(a.FLOW_RULES, provider='隔离样例', dataSha256=a.sha256(data))
        for field in ('classificationEvidence', 'availabilityEvidence'):
            doc[field] = a.record(self.folder / (field + '.json'), {'description': field})
        doc.update(changes)
        review = a.record(self.folder / 'r.json', doc)
        path = self.folder / 'src.json'
        a.record(path, dict(data=a.relative(data), review=review))
        return path

    def run_assembly(self, path):
        with patch.object(a.jq, 'market', return_value=self.core), \
                patch.object(a.jq, 'load_valuations', return_value=self.vals), \
                patch.object(a, 'confirm_keys'):
            return a.assemble(path, self.folder/'output')

    def test_roundtrip_through_original(self):
        path = self.run_assembly(self.write())
        frame = a.flow.load_verified(path)
        self.assertEqual(len(frame), 21*81)
        self.assertEqual(len(frame[a.flow.FLOW].dropna()), 6*81)
        self.assertTrue(frame.close.eq(11).all())
        self.assertTrue(frame.money.eq(1000000).all())
        self.assertTrue(frame.volume.eq(100000).all())
        statuses = {c: dict.fromkeys(self.days, '1') for c in self.core['stocks']}
        histories = self.days, {d: set(cs) for d, cs in self.core['members'].items()}, statuses
        actual = a.flow.prepare(path, context=histories)
        self.assertEqual(actual[a.flow.CAPITAL].shape, (162, 4))
        self.assertEqual(actual[a.flow.KLINE].shape, (162, 7))

    def test_late(self):
        self.df.loc[0, 'availableAt'] = self.days[-6]+'T18:30:01+08:00'
        with self.assertRaisesRegex(ValueError, '可见时间'):
            a.source_data(self.write())

    def test_unverified_original(self):
        with self.assertRaisesRegex(ValueError, '20:00'):
            a.source_data(self.write(provider='JoinQuant.get_money_flow'))

    def test_invalid_shares(self):
        self.vals[self.days[-1], '000001'] = (234, 3.5, '2026-01-01', '2026-01-01')
        with self.assertRaisesRegex(ValueError, '估值'):
            self.run_assembly(self.write())

    def test_invalid_dividend(self):
        self.core['stocks']['000001']['adjustments'][0]['availableAt'] = '2026-01-01T09:00:00+08:00'
        with self.assertRaisesRegex(ValueError, '尚不可见'):
            self.run_assembly(self.write())

    def test_missing_opening_history(self):
        self.df = self.df.drop(0)
        with self.assertRaisesRegex(ValueError, '预热缺失'):
            self.run_assembly(self.write())

    def test_invalid_fields_and_no_output(self):
        self.df.loc[0, 'net_amount_main'] += 100
        with self.assertRaisesRegex(ValueError, '拆分'):
            self.run_assembly(self.write())
        self.assertFalse((self.folder/'output').exists())


if __name__ == '__main__':
    unittest.main()
