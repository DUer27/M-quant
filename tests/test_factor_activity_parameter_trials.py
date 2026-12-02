import copy
from pathlib import Path
import sys
import unittest

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import factor_activity_parameter_trials as trials


class ParameterTrialTests(unittest.TestCase):
    def config(self):
        return {'simulation': {'topN': 10, 'riskReduceAt': .06, 'riskExitAt': .09, 'initialCapital': 100000,
                               'riskBudget': .1, 'commissionRate': .00025},
                'trainPeriods': 252, 'factors': [{'id': 'x', 'direction': -1, 'enabled': True, 'lookback': 20}]}

    def group(self, navs=None, exposure=.5, ledger=None, first_fee=0.):
        dates = pd.bdate_range('2025-01-02', periods=30)
        navs = navs or ([100000 + 100 * (i + 1) for i in range(30)] if exposure else [100000.] * 30)
        notional = 100000 * exposure - first_fee if exposure else 0.
        cash = 100000 - notional - first_fee
        if ledger is None:
            ledger = ([{'date': str(dates[0].date()), 'code': '000001', 'side': 'buy',
                        'units': notional / 10., 'price': 10., 'notional': notional,
                        'fee': first_fee, 'cashAfter': cash}] if exposure else [])
        return {'status': 'ok', 'ledgerComplete': True,
                'metrics': {'initialCapital': 100000, 'valuationComplete': True,
                            'riskBudgetBreached': False, 'totalFees': first_fee},
                'curve': [{'date': str(d.date()), 'nav': nav, 'cash': cash,
                           'holdingsValue': nav - cash, 'exposure': (nav - cash) / nav}
                          for d, nav in zip(dates, navs)],
                'ledger': ledger}, [str(d.date()) for d in dates]

    def test_grid_is_nine_and_only_changes_declared_three_parameters(self):
        config = self.config()
        before = copy.deepcopy(config)
        candidates = trials.build_candidates(config)
        self.assertEqual(len(candidates), 9)
        self.assertEqual(config, before)
        self.assertEqual(len({c['id'] for c in candidates}), 9)
        self.assertEqual([(c['parameters']['topN'], c['parameters']['riskReduceAt'], c['parameters']['riskExitAt']) for c in candidates],
                         [(n, a, b) for n in (5, 10, 20) for a, b in ((.03, .06), (.04, .08), (.06, .09))])
        for candidate in candidates:
            altered = copy.deepcopy(candidate['config'])
            for key in ('topN', 'riskReduceAt', 'riskExitAt'):
                altered['simulation'][key] = config['simulation'][key]
            self.assertEqual(altered, config)

    def test_split_leaves_eighty_days_and_three_chronological_development_segments(self):
        calendar = pd.bdate_range('2024-01-02', periods=704)
        split = trials.split_evaluation_calendar(calendar, str(calendar[292].date()))
        self.assertEqual(split['developmentPeriods'], 332)
        self.assertEqual(split['tailPeriods'], 80)
        self.assertEqual(split['developmentEnd'], str(calendar[-81].date()))
        self.assertEqual(split['tailStart'], str(calendar[-80].date()))
        dates = [day for segment in split['segments'] for day in segment['dates']]
        self.assertEqual(dates, [str(d.date()) for d in calendar[292:-80]])
        self.assertLess(dates[-1], split['tailStart'])
        with self.assertRaises(ValueError):
            trials.split_evaluation_calendar(calendar[-100:], str(calendar[-100].date()))

    def test_summaries_include_first_day_costs_and_boundary_returns(self):
        group, dates = self.group(navs=[99000 + 100 * i for i in range(30)], first_fee=1000.)
        result = trials.summarize_development(group, dates, 100000)
        self.assertAlmostEqual(result['totalReturn'], .019)
        self.assertAlmostEqual(result['maxDrawdown'], .01)
        self.assertAlmostEqual(result['segments'][0]['totalReturn'], -.001)
        self.assertAlmostEqual(result['segments'][1]['totalReturn'], 100900 / 99900 - 1)
        self.assertEqual(result['activeDays'], 30)
        self.assertTrue(result['eligible'])
        self.assertEqual(result['auditStatus'], 'active')

    def test_missing_valuation_gaps_risk_breach_and_cash_cannot_be_selected(self):
        for modifier in ('missing_nav', 'missing_day', 'breach', 'all_cash', 'ledger_incomplete'):
            group, dates = self.group()
            if modifier == 'missing_nav': group['curve'][7]['nav'] = None
            elif modifier == 'missing_day': group['curve'].pop(3)
            elif modifier == 'breach': group['metrics']['riskBudgetBreached'] = True
            elif modifier == 'all_cash':
                group, dates = self.group(exposure=0)
            else: group['ledgerComplete'] = False
            result = trials.summarize_development(group, dates, 100000)
            self.assertFalse(result['eligible'], modifier)
            self.assertGreater(len(result['rejectionReasons']), 0)

    def test_selection_ignores_tail_and_uses_worst_segment_before_total_return(self):
        def candidate(identity, returns, total, tail):
            return {'id': identity, 'development': {'eligible': True, 'segments': [{'totalReturn': x} for x in returns],
                    'totalReturn': total, 'maxDrawdown': .05}, 'tail': tail}
        candidates = [candidate('p01', [.01, .02, .03], .2, 100), candidate('p02', [.02, .02, .02], .1, -100)]
        self.assertEqual(trials.select_candidate(candidates)['selectedId'], 'p02')
        candidates.reverse()
        self.assertEqual(trials.select_candidate(candidates)['selectedId'], 'p02')
        for c in candidates: c['development']['eligible'] = False
        self.assertIsNone(trials.select_candidate(candidates)['selectedId'])
        self.assertEqual(trials.select_candidate(candidates)['status'], 'no_eligible_candidate')

    def test_empty_curve_and_duplicate_dates_are_never_eligible(self):
        group, dates = self.group()
        group['curve'] = []
        self.assertFalse(trials.summarize_development(group, [], 100000)['eligible'])
        group, dates = self.group()
        group['curve'][4]['date'] = group['curve'][3]['date']
        self.assertFalse(trials.summarize_development(group, dates, 100000)['eligible'])

    def test_trade_on_cash_exit_day_counts_as_activity_but_zero_exposure_still_fails_exposure_gate(self):
        group, dates = self.group(exposure=0)
        group['ledger'] = [{'date': dates[0], 'code': '000001', 'side': side,
                            'units': 100., 'price': 10., 'notional': 1000., 'fee': 0., 'cashAfter': cash}
                           for side, cash in [('buy', 99000.), ('sell', 100000.)]]
        summary = trials.summarize_development(group, dates, 100000)
        self.assertEqual(summary['activeDays'], 1)
        self.assertIn('开发段平均仓位不足10%', summary['rejectionReasons'])
        self.assertFalse(summary['eligible'])
        self.assertEqual(summary['auditStatus'], 'active')

    def test_forged_complete_flags_cannot_replace_real_cash_and_ledger_audit(self):
        for corruption in ('missing_cash', 'cash_drift_empty_ledger', 'wrong_trade_notional'):
            group, dates = self.group()
            group['strategyEvidence'] = {'status': 'active', 'recentReturnEvidence': {'verified': True}}
            if corruption == 'missing_cash':
                for row in group['curve']: row.pop('cash')
            elif corruption == 'cash_drift_empty_ledger':
                group, dates = self.group(exposure=0)
                group['curve'][8].update(nav=101000., cash=101000.)
                group['strategyEvidence'] = {'status': 'active'}
            else:
                group['ledger'][0]['notional'] += 100.
            result = trials.summarize_development(group, dates, 100000)
            self.assertFalse(result['eligible'], corruption)
            self.assertEqual(result['auditStatus'], 'insufficient_data', corruption)
            self.assertGreater(len(result['auditReasons']), 0)
            self.assertIsNone(result['totalReturn'], corruption)

    def test_low_statistical_sample_is_not_an_accounting_failure(self):
        group, dates = self.group()
        summary = trials.summarize_development(group, dates, 100000)
        self.assertEqual(summary['auditStatus'], 'active')
        self.assertTrue(summary['eligible'])
        self.assertFalse(any('核账' in reason for reason in summary['rejectionReasons']))

    def test_review_is_gated_until_selection_and_loader_truncates_before_engine(self):
        config = self.config()
        calendar = pd.bdate_range('2024-01-02', periods=12)
        frame = pd.DataFrame({'date': calendar, 'code': ['000001'] * 12, 'close': range(12)})
        frozen = trials.FrozenSource(frame, calendar, {'lastDate': str(calendar[-1].date())})
        f, c, data = frozen.load(None, {'asOf': str(calendar[5].date())})
        self.assertEqual(len(f), 6)
        self.assertEqual(len(c), 6)
        self.assertEqual(data['lastDate'], str(calendar[5].date()))
        f.loc[0, 'close'] = -99
        self.assertEqual(frozen.frame.loc[0, 'close'], 0)


if __name__ == '__main__':
    unittest.main()
