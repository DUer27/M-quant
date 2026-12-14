"""披露先后、原公式缺项处理与实盘选股输入的回归测试，不运行回测。"""
import sys
from pathlib import Path
import unittest

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent))
import prepare_three_year_jq_inputs as pipeline


def report(period, published, value):
    return dict(code='000001', period=period, publishedDate=published, values=dict.fromkeys(pipeline.FIELDS, value))


class FinancialTests(unittest.TestCase):
    def test_disclosure_cutoff_latest_period_no_carry(self):
        old = report('2023Q3', '2023-10-30', 22.)
        annual = report('2023Q4', '2024-04-18', 20.)
        q1 = report('2024Q1', '2024-04-18', None)
        members = {'2024-04-18': ['000001'], '2024-04-19': ['000001']}
        rows = list(pipeline.asof_quarters([annual, q1, old], members))
        self.assertEqual([row[2]['period'] for row in rows], ['2023Q3', '2024Q1'])
        self.assertIsNone(rows[1][2]['values']['roe'])

    def test_reject_ambiguous_or_late(self):
        r = report('2023Q3', '2023-10-30', 22.)
        with self.assertRaises(ValueError):
            list(pipeline.asof_quarters([r, r], {}))
        with self.assertRaises(ValueError):
            list(pipeline.asof_quarters([r], {'2023-10-30': ['000001']}))
        with self.assertRaises(ValueError):
            list(pipeline.asof_quarters([report('2023Q3', '2023-10-30', np.inf)], {}))

    def test_neutral_is_a_rank_not_a_raw_value(self):
        scope = pipeline.financial_scope()
        raw = pd.Series([-1., None, 100., 100.])
        np.testing.assert_allclose(scope['rank01'](raw), [1/3, .5, 5/6, 5/6])
        self.assertTrue(pd.isna(raw.iloc[1]))
        self.assertEqual(scope['HORIZONS'], [])
        self.assertEqual(scope['MIN_CROSS_SECTION'], 80)

    def test_reject_future_valuation(self):
        with self.assertRaises(ValueError):
            pipeline.valuations_for({('2024-03-01','000001'):(1.,2.,'2024-02-01','2024-03-04')},
                                    '2024-03-01','000001')

    def test_financial_artifacts_if_installed(self):
        path = pipeline.AUDIT / 'quality-installed.json'
        if not all(p.is_file() for p in (path, pipeline.EVIDENCE, pipeline.AUDIT / 'pit/factors.json')):
            self.skipTest('本机未制作真实输入')
        check = pipeline.read(path)['checks'][0]
        evidence = pipeline.read(pipeline.EVIDENCE)
        pipeline.validate_financial_evidence(evidence)
        factors = pipeline.read(pipeline.AUDIT / 'pit/factors.json')
        self.assertEqual(factors['evidence'], pipeline.ref(pipeline.EVIDENCE))
        self.assertEqual(check['rows']+check['excluded'], 727*300)
        self.assertEqual(check['selected'], 727*30)
        self.assertEqual(check['complete'], factors['byFieldCount']['8'])
        self.assertEqual(check['allMissingSelected'], factors['top30ByFieldCount'].get('0',0))


if __name__ == '__main__':
    unittest.main()
