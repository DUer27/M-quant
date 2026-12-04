"""仅合成单元测试，验证日线特征因果性与缺失输入处理。"""
import unittest

import numpy as np
import pandas as pd

from ohlcv_strategy_factors import RAW_COLUMNS, raw_features, ranked_features


def fixture():
    days = pd.bdate_range('2026-07-01', periods=85).strftime('%Y-%m-%d').tolist()
    codes = [str(600000 + index) for index in range(300)]
    rows = []
    for index, code in enumerate(codes):
        for position, day in enumerate(days):
            close = 10 + index / 100 + position / 300 + np.sin(position + index / 7) / 5
            rows.append({'date': day, 'code': code, 'open': close - .01, 'close': close, 'raw_close': close,
                         'high': close + .2, 'low': close - .2, 'volume': 1000000 + position * 100,
                         'amount': close * (1000000 + position * 100), 'turnover': .5 + index / 100,
                         'isST': '0', 'tradestatus': '1', 'listedSessions': 1000})
    memberships = {day: {'members': [{'code': 'sh.' + code, 'updateDate': day} for code in codes], 'versionDates': [day]} for day in days}
    return pd.DataFrame(rows), memberships, days


class OhlcvFeaturesTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.frame, cls.memberships, cls.days = fixture()
        cls.features = raw_features(cls.frame)

    def test_future_price_and_turnover_changes_do_not_change_earlier_features(self):
        cutoff = self.days[70]
        changed = self.frame.copy()
        future = changed['date'] > cutoff
        changed.loc[future, ['open', 'high', 'low', 'close', 'turnover']] *= 5
        recomputed = raw_features(changed)
        np.testing.assert_allclose(self.features.loc[self.features['date'] <= cutoff, RAW_COLUMNS],
                                   recomputed.loc[recomputed['date'] <= cutoff, RAW_COLUMNS], equal_nan=True)
        self.assertFalse(any('future' in column or 'regime' in column for column in recomputed.columns))

    def test_missing_turnover_is_explicitly_excluded_not_ranked_as_zero(self):
        day = self.days[-1]
        changed = self.frame.copy()
        changed.loc[(changed['date'] == day) & (changed['code'] == '600000'), 'turnover'] = np.nan
        result = ranked_features(raw_features(changed), self.memberships, day, day)[day]
        self.assertEqual(len(result['members']), 300)
        self.assertEqual(len(result['eligible']), 299)
        self.assertEqual(result['excluded'], [{'code': '600000', 'reason': 'source_missing_or_invalid:turnover'}])

    def test_historical_st_and_nontrading_are_accounted_for_before_ranking(self):
        day = self.days[-1]
        changed = self.features.copy()
        changed.loc[(changed['date'] == day) & (changed['code'] == '600000'), 'isST'] = '1'
        changed.loc[(changed['date'] == day) & (changed['code'] == '600001'), 'tradestatus'] = '0'
        result = ranked_features(changed, self.memberships, day, day)[day]
        self.assertEqual(len(result['eligible']), 298)
        self.assertEqual({row['reason'] for row in result['excluded']}, {'historical_ST', 'historical_nontrading'})

    def test_future_membership_and_incomplete_member_history_fail(self):
        day = self.days[-1]
        bad = {day: {**self.memberships[day], 'versionDates': ['2099-01-01']}}
        with self.assertRaisesRegex(ValueError, '来自未来'):
            ranked_features(self.features, bad, day, day)
        with self.assertRaisesRegex(ValueError, '覆盖不完整'):
            ranked_features(self.features[self.features['code'] != '600000'], self.memberships, day, day)


if __name__ == '__main__':
    unittest.main()
