"""核对抽取后的原公式没有改变数值，也没有保留未来标签。"""
import importlib.util
import unittest

import numpy as np
import pandas as pd

from prepare_three_year_lcr_inputs import historical_kernel, SCRIPTS


class OriginalFormulaTest(unittest.TestCase):
    def test_price_and_cross_section_match_original_source(self):
        source = SCRIPTS / 'm_quant_csi500_low_crowding_reversal_index_enhancement.py'
        spec = importlib.util.spec_from_file_location('lcr_original_comparison', source)
        original = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(original)
        adapted = historical_kernel()
        dates = pd.bdate_range('2021-01-01', periods=180)
        rows = []
        for j, code in enumerate(['000001', '000002', '000003']):
            for i, day in enumerate(dates):
                close = 10 + j + np.sin(i / 7 + j)
                rows.append({'time': day, 'code': code, 'open': close * .99, 'high': close * 1.02,
                             'low': close * .98, 'close': close, 'volume': 1000 + i * (j + 1), 'money': 10000 + i * 100})
        supplied = pd.DataFrame(rows)
        original.SLICE_START, original.SLICE_END = dates[0].strftime('%Y-%m-%d'), dates[-1].strftime('%Y-%m-%d')
        original.get_trade_days = lambda **kwargs: dates
        original.get_index_stocks = lambda *args, **kwargs: ['000001', '000002', '000003']
        original.get_price = lambda *args, **kwargs: supplied.copy()
        expected_price, members, test_days, codes = original.build_price_base()
        actual_price = adapted.historical_price_features(original.normalize_price_frame(supplied))
        labels = [column for column in expected_price if column.startswith('future_return_')]
        pd.testing.assert_frame_equal(expected_price.drop(columns=labels), actual_price)
        self.assertFalse(any('future' in column for column in actual_price))
        valuations = expected_price[['date', 'code']].copy()
        valuations['market_cap'] = np.tile([100., 150., 210.], len(valuations) // 3)
        valuations['turnover_ratio'] = .5 + np.arange(len(valuations)) % 10 / 10
        regimes = pd.DataFrame({'date': dates, 'market_vol_20d': .2, 'market_regime': 'medium_volatility', 'market_regime_name': 'medium'})
        for module, price in [(original, expected_price), (adapted, actual_price)]:
            module.MIN_CROSS_SECTION = 1
            module.build_price_base = lambda price=price: (price, members, test_days, codes)
            module.fetch_fundamentals_for_days = lambda universe: valuations
            module.build_market_regime_table = lambda: regimes
        expected, _ = original.build_factor_table()
        actual, _ = adapted.build_factor_table()
        pd.testing.assert_frame_equal(expected.drop(columns=labels), actual)


if __name__ == '__main__':
    unittest.main()
