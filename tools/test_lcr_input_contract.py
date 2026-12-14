import importlib.util
import json
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

from lcr_input_contract import SOURCE, ROOT, inspect_lcr_inputs, load_original_scores


class InputContractTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.folder = self.root / 'outputs/sources/joinquant/inbox/csi500_lcr_slices'
        self.folder.mkdir(parents=True)
        self.calendar = ['2022-12-30', '2023-01-03', '2023-01-04', '2023-01-05']

    def write(self, dates, count=500, name='slice.json'):
        rows = [{'date': day, 'code': f'{i:06d}.XSHG'} for day in dates for i in range(count)]
        (self.folder / name).write_text(json.dumps({'source': SOURCE, 'factor_rows': rows}), encoding='utf-8')

    def check(self, versions=('v2_1',)):
        return inspect_lcr_inputs('2023-01-01', '2023-01-05', root=self.root, calendar=self.calendar, versions=versions)

    def test_future_members_do_not_cover_past(self):
        self.write(['2023-01-04'])
        report = self.check()
        self.assertFalse(report['ready'])
        self.assertEqual(report['blockers'][0]['dates'], ['2023-01-03'])

    def test_prior_membership_is_carried_only_forward(self):
        self.write(['2022-12-30'])
        self.assertTrue(self.check()['ready'])
        self.assertFalse(self.check(('v0',))['ready'])

    def test_incomplete_and_duplicate_members_block(self):
        self.write(['2023-01-03'], count=499)
        self.assertFalse(self.check()['ready'])
        self.write(['2023-01-03'], count=1, name='duplicate.json')
        self.assertIn('LCR_SLICE_INVALID', [item['code'] for item in self.check()['blockers']])

    def test_original_formula_values_and_no_future_effect(self):
        import pandas as pd
        import numpy as np
        function = load_original_scores()
        source = ROOT / 'outputs/position-stress/scripts/position_stress_lab.py'
        # 独立读取原函数及其原始数学依赖，逐值核对调用入口；不重写评分权重。
        import ast
        tree = ast.parse(source.read_text(encoding='utf-8-sig'))
        names = {'add_strategy_scores', 'clip01', 'rank_pct'}
        functions = ast.Module(body=[node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in names], type_ignores=[])
        namespace = {'pd': pd, 'np': np}
        exec(compile(functions, str(source), 'exec'), namespace)
        days = pd.bdate_range('2022-09-01', periods=100).strftime('%Y-%m-%d')
        rows = []
        for index, code in enumerate(['000001', '000002', '000003']):
            for i, day in enumerate(days):
                close = 10 + index + np.sin(i / 5 + index)
                rows.append({'date': day, 'code': code, 'open': close*.99, 'high': close*1.02, 'low': close*.98, 'close': close, 'volume': 1000+i*(index+1), 'amount': 10000+i*100, 'change_pct': np.nan})
        history = pd.DataFrame(rows)
        keys = history.loc[history.date >= days[-5], ['code', 'date']]
        actual = function(keys, history)
        expected = namespace['add_strategy_scores'](keys, history)
        pd.testing.assert_frame_equal(actual, expected)
        prefix = history.loc[history.date <= days[-3]]
        truncated = function(keys.loc[keys.date <= days[-3]], prefix)
        pd.testing.assert_frame_equal(actual.loc[actual.date <= days[-3]].reset_index(drop=True), truncated.reset_index(drop=True))

    def test_benchmark_partition_and_exact_dates(self):
        from prepare_pool_backtest import index_rows
        cache = self.root / 'source-cache'
        cache.mkdir()
        ranges = [('2022-12-30', '2022-12-31'), ('2023-01-01', '2023-12-31'), ('2024-01-01', '2024-12-31'), ('2025-01-01', '2025-12-31')]
        expected = ['2022-12-30', '2023-01-03', '2024-01-02', '2025-12-31']
        for (low, high), day in zip(ranges, expected):
            (cache / f'csi500-tencent-{low}-{high}.json').write_text(json.dumps({'data': {'sh000905': {'day': [[day, '100', '101']]}}}), encoding='utf-8')
        with patch('prepare_pool_backtest.fingerprint', side_effect=lambda path: {'file': path.name, 'sha256': 'a'*64}):
            benchmark, sources = index_rows(expected[1], expected[-1], expected[0], self.root, expected)
            self.assertEqual(len(sources), 4)
            self.assertEqual([row['date'] for row in benchmark['rows']], expected)
            with self.assertRaisesRegex(ValueError, '逐日日期'):
                index_rows(expected[1], expected[-1], expected[0], self.root, [expected[0], '2023-01-04', *expected[2:]])


if __name__ == '__main__':
    unittest.main()
