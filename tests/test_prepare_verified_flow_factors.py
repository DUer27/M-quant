import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import prepare_verified_flow_factors as f


class TestVerifiedFlow(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name)
        self.days = list(pd.bdate_range('2024-01-01', periods=22).strftime('%Y-%m-%d'))
        self.codes = [f'{i:06}' for i in range(1, 82)]
        self.context = (self.days, {d: set(self.codes) for d in self.days[-3:]},
                        {code: dict.fromkeys(self.days, '1') for code in self.codes})
        rows = []
        for t, day in enumerate(self.days):
            for i, code in enumerate(self.codes):
                xl, large, small = (i + t) % 17 - 9, i % 11 - 5, 3 - i % 5
                row = dict(code=code, date=day, open=10, close=10 + (i % 5) * .2,
                           low=9.95, high=10.9, volume=100000 + i * t,
                           money=1_000_000, turnover_ratio=i / 10, market_cap=i + 100,
                           availableAt=day + 'T18:30:00+08:00')
                for g, n in zip(f.GROUPS, [xl + large, xl, large, small]):
                    row['net_amount_' + g] = row['net_pct_' + g] = n
                rows.append(row)
        self.frame = pd.DataFrame(rows)

    def write(self, **changes):
        def ref(path):
            return {'file': path.name, 'sha256': f.sha256(path)}
        data = self.folder / 'synthetic.csv'
        self.frame.to_csv(data, index=False)
        review = {'provider': 'synthetic_fixture', 'dataSha256': f.sha256(data), **f.CHECKS}
        for key in ('rawSource', 'classificationEvidence', 'availabilityEvidence', 'marketEvidence'):
            evidence = self.folder / key
            evidence.write_text('fixture for ' + key, encoding='utf-8')
            review[key] = ref(evidence)
        review.update(changes)
        checked = self.folder / 'fixture-review.json'
        checked.write_text(json.dumps(review), encoding='utf-8')
        path = self.folder / 'manifest.json'
        path.write_text(json.dumps({'data': ref(data), 'review': ref(checked)}), encoding='utf-8')
        return path

    def test_original_functions_and_no_future_labels(self):
        results = f.prepare(self.write(), context=self.context)
        self.assertEqual(results[f.CAPITAL].shape, (243, 4))
        self.assertEqual(results[f.KLINE].shape, (243, 7))
        self.assertFalse(any('future' in key for key in results[f.KLINE]))
        expected = self.frame.sort_values(['code', 'date'])
        rolling = expected.groupby('code').net_pct_main.transform(lambda s: s.rolling(5).mean())
        votes = (expected.net_pct_main > 0).astype(int) + (expected.net_pct_xl > 0).astype(int)
        votes += (expected.net_pct_l > 0).astype(int) + (rolling > 0).astype(int)
        expected = expected.assign(capital_source_count=votes)
        expected['date'] = pd.to_datetime(expected.date)
        out = results[f.KLINE]
        np.testing.assert_equal(out.capital_source_count.to_numpy(),
                                expected.set_index(f.KEY).loc[out.index].capital_source_count.to_numpy())
        self.frame.loc[self.frame.date == self.days[-1], 'volume'] *= 3
        changed = f.prepare(self.write(), context=self.context)
        pd.testing.assert_frame_equal(results[f.KLINE].iloc[:-81], changed[f.KLINE].iloc[:-81], check_exact=True)

    def test_missing_traded_or_warmup_row(self):
        self.frame = self.frame.drop(0)
        with self.assertRaisesRegex(ValueError, '缺口'):
            f.prepare(self.write(), context=self.context)

    def test_flow_window_independent_of_price_window(self):
        self.frame.loc[0, f.FLOW] = np.nan
        f.prepare(self.write(), context=self.context)
        self.frame.loc[self.frame.date == self.days[-7], f.FLOW] = np.nan
        with self.assertRaisesRegex(ValueError, '五日窗口'):
            f.prepare(self.write(), context=self.context)

    def test_reject_after_decision_and_unverified_time(self):
        with self.assertRaisesRegex(ValueError, '20:00'):
            f.load_verified(self.write(provider='JoinQuant.get_money_flow'))
        for t in ('20:00:00+08:00', '10:30:01Z', '18:30:00', '14:30:00+08:00'):
            self.frame.loc[0, 'availableAt'] = self.days[0] + 'T' + t
            with self.assertRaises(ValueError):
                f.load_verified(self.write())

    def test_reject_unsupported_source_and_units(self):
        for overrides in ({'amountUnit': 'CNY'}, {'classification': 'Sina'}, {'directionVerified': False},
                          {'availabilityEvidence': None}, {'ratioUnit': 'fraction'}, {'dataSha256': 'invalid'}):
            with self.assertRaises(ValueError):
                f.load_verified(self.write(**overrides))
        self.frame['net_pct_main'] = self.frame.net_pct_main.astype(float)
        self.frame.loc[0, 'net_pct_main'] /= 100
        with self.assertRaisesRegex(ValueError, '单位'):
            f.load_verified(self.write())

    def test_reject_fingerprint_duplicate_and_future(self):
        path = self.write()
        (self.folder / 'marketEvidence').write_text('changed', encoding='utf-8')
        with self.assertRaisesRegex(ValueError, '指纹'):
            f.load_verified(path)
        self.frame.loc[0] = self.frame.loc[1]
        with self.assertRaisesRegex(ValueError, '重复'):
            f.load_verified(self.write())
        self.frame['future_return_5'] = 0
        with self.assertRaisesRegex(ValueError, '非输入列'):
            f.load_verified(self.write())


if __name__ == '__main__':
    unittest.main()
