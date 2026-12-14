import unittest

import numpy as np
import pandas as pd

from prepare_three_year_regime_inputs import causal_regimes


class CausalRegimeTest(unittest.TestCase):
    def test_future_returns_cannot_change_past_market_state(self):
        series = pd.Series(np.sin(np.arange(400) / 9) * np.linspace(.001, .025, 400),
                           index=pd.bdate_range('2021-01-01', periods=400))
        baseline = causal_regimes(series)
        changed = series.copy()
        changed.iloc[280:] = np.linspace(-.9, .9, 120)
        pd.testing.assert_frame_equal(baseline.iloc[:280], causal_regimes(changed).iloc[:280])
        pd.testing.assert_frame_equal(baseline.iloc[:280], causal_regimes(series.iloc[:280]))

    def test_each_state_matches_original_qcut_on_visible_prefix(self):
        series = pd.Series(np.sin(np.arange(150) / 7) * .01)
        actual = causal_regimes(series)
        for end in range(100, len(series)):
            visible = actual.volatility20.iloc[:end + 1].dropna()
            expected = pd.qcut(visible.rank(method='first'), 3,
                              labels=['low_volatility', 'medium_volatility', 'high_volatility']).iloc[-1]
            self.assertEqual(expected, actual.regime.iloc[end])


if __name__ == '__main__':
    unittest.main()
