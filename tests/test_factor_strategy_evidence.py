"""Synthetic behavioral checks for strategy evidence, never used as market data."""
import copy
import datetime as dt
import importlib.util
import json
import math
from pathlib import Path
import unittest

MODULE = Path(__file__).resolve().parents[1] / 'tools' / 'factor_strategy_evidence.py'


def dates(count):
    result, day = [], dt.date(2024, 1, 2)
    while len(result) < count:
        if day.weekday() < 5:
            result.append(day.isoformat())
        day += dt.timedelta(days=1)
    return result


def fixture(values, *, active=True, first_fee=0.):
    days, capital = dates(len(values)), 1000.
    ledger = []
    if active and values:
        notional = capital - first_fee
        ledger = [dict(date=days[0], code='000001', side='buy', units=notional / 10.,
                       price=10., notional=notional, fee=first_fee, cashAfter=0.)]
    return dict(id='D', status='ok', ledgerComplete=True, ledger=ledger,
                metrics=dict(initialCapital=capital, valuationComplete=True,
                             totalFees=first_fee, riskBudgetBreached=False),
                requiresReview=False, curve=[dict(date=day, nav=value,
                    cash=0. if active else value, holdingsValue=value if active else 0.,
                    exposure=1. if active else 0.) for day, value in zip(days, values)])


class StrategyEvidenceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not MODULE.exists():
            raise AssertionError('strategy evidence module has not been implemented')
        spec = importlib.util.spec_from_file_location('factor_strategy_evidence', MODULE)
        cls.module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.module)

    def evaluate(self, group, **kwargs):
        before = copy.deepcopy(group)
        result = self.module.evaluate_strategy(group, **kwargs)
        json.dumps(result, allow_nan=False)
        self.assertEqual(group, before)
        return result

    def test_initial_capital_keeps_the_first_day_loss_and_first_day_cost(self):
        result = self.evaluate(fixture([990.], first_fee=10.), horizon=1, min_active_blocks=1)
        self.assertAlmostEqual(result['recentReturnEvidence']['mean'], -.01)
        self.assertEqual(result['recentReturnEvidence']['count'], 1)
        self.assertIsNone(result['recentReturnEvidence']['standardError'])
        self.assertEqual(result['historicalSuccess']['successes'], 0)

    def test_block_drawdown_includes_the_pre_first_close_capital_anchor(self):
        values = [890.] + [1100.] * 9
        result = self.evaluate(fixture(values), min_active_blocks=1)
        self.assertEqual(result['historicalSuccess']['activeBlocks'], 1)
        self.assertEqual(result['historicalSuccess']['successes'], 0)

    def test_success_frequency_requires_twenty_active_nonoverlapping_blocks(self):
        values = [1000. * 1.001 ** (i + 1) for i in range(230)]
        result = self.evaluate(fixture(values))
        history = result['historicalSuccess']
        self.assertEqual(history['nonOverlappingBlocks'], 23)
        self.assertEqual(history['activeBlocks'], 23)
        self.assertEqual(history['cashOnlyBlocks'], 0)
        self.assertEqual(history['successes'], 23)
        self.assertEqual(history['frequency'], 1.)
        self.assertGreater(history['interval']['low'], .8)
        self.assertLessEqual(history['interval']['high'], 1.)
        self.assertIn('独立', history['interval']['assumptions'])
        self.assertEqual(result['status'], 'active')
        self.assertEqual(result['evidenceState'], 'positive')
        self.assertIsNone(result['futureSuccessProbability'])
        self.assertEqual(result['recentReturnEvidence']['count'], 120)
        self.assertEqual(result['recentReturnEvidence']['hacLag'], 9)

    def test_low_sample_observed_frequency_never_becomes_a_probability_or_positive_label(self):
        result = self.evaluate(fixture([1000. * 1.001 ** (i + 1) for i in range(190)]))
        history = result['historicalSuccess']
        self.assertEqual(history['activeBlocks'], 19)
        self.assertEqual(history['observedFrequency'], 1.)
        self.assertIsNone(history['frequency'])
        self.assertIsNone(history['interval'])
        self.assertTrue(history['descriptiveOnly'])
        self.assertEqual(result['evidenceState'], 'insufficient')

    def test_negative_and_zero_return_evidence_are_not_called_predictive_activity(self):
        negative = self.evaluate(fixture([1000. * .999 ** (i + 1) for i in range(230)]))
        self.assertEqual(negative['evidenceState'], 'negative')
        self.assertEqual(negative['status'], 'paused')
        self.assertTrue(negative['observedRiskBudgetBreached'])
        flat = self.evaluate(fixture([1000.] * 230))
        self.assertEqual(flat['status'], 'active')
        self.assertEqual(flat['evidenceState'], 'inconclusive')

    def test_full_cash_is_reported_separately_and_excluded_from_return_precision(self):
        result = self.evaluate(fixture([1000.] * 220, active=False))
        self.assertEqual(result['status'], 'cash_only')
        self.assertEqual(result['activeDays'], 0)
        self.assertEqual(result['historicalSuccess']['cashOnlyBlocks'], 22)
        self.assertEqual(result['historicalSuccess']['activeBlocks'], 0)
        self.assertIsNone(result['historicalSuccess']['observedFrequency'])
        self.assertIsNone(result['historicalSuccess']['frequency'])
        self.assertEqual(result['recentReturnEvidence']['count'], 0)
        self.assertIsNone(result['recentReturnEvidence']['mean'])
        self.assertEqual(result['evidenceState'], 'insufficient')

    def test_round_trip_activity_is_visible_even_when_all_closing_exposures_are_zero(self):
        group = fixture([1000.] * 10, active=False)
        day = group['curve'][0]['date']
        group['ledger'] = [dict(date=day, code='000001', side=side, units=100., price=10.,
                                notional=1000., fee=0., cashAfter=cash)
                           for side, cash in [('buy', 0.), ('sell', 1000.)]]
        result = self.evaluate(group)
        self.assertEqual(result['activeDays'], 1)
        self.assertEqual(result['historicalSuccess']['activeBlocks'], 1)
        self.assertEqual(result['historicalSuccess']['cashOnlyBlocks'], 0)

    def test_previous_close_exposure_makes_liquidation_day_active(self):
        group = fixture([1000.] * 30)
        exit_day = group['curve'][10]['date']
        group['ledger'].append(dict(date=exit_day, code='000001', side='sell', units=100.,
                                   price=10., notional=1000., fee=0., cashAfter=1000.))
        for point in group['curve'][10:]:
            point.update(cash=1000., holdingsValue=0., exposure=0.)
        result = self.evaluate(group)
        self.assertEqual(result['activeDays'], 11)
        self.assertEqual(result['historicalSuccess']['activeBlocks'], 2)
        self.assertEqual(result['historicalSuccess']['cashOnlyBlocks'], 1)

    def test_missing_nav_does_not_bridge_labels_or_publish_frequency(self):
        group = fixture([1000. * 1.001 ** (i + 1) for i in range(230)])
        group['curve'][210]['nav'] = None
        result = self.evaluate(group)
        self.assertEqual(result['status'], 'insufficient_data')
        self.assertIsNone(result['historicalSuccess']['frequency'])
        self.assertEqual(result['recentReturnEvidence']['calendarPeriods'], 120)
        self.assertEqual(result['recentReturnEvidence']['count'], 0)
        self.assertIsNone(result['recentReturnEvidence']['mean'])
        self.assertEqual(result['evidenceState'], 'insufficient')

    def test_invalid_dates_are_not_silently_sorted_or_deduplicated(self):
        for mode in ['duplicate', 'reordered', 'invalid']:
            group = fixture([1000.] * 30)
            if mode == 'duplicate':
                group['curve'][1]['date'] = group['curve'][0]['date']
            elif mode == 'reordered':
                group['curve'][1], group['curve'][2] = group['curve'][2], group['curve'][1]
            else:
                group['curve'][0]['date'] = 'not-a-date'
            result = self.evaluate(group)
            self.assertEqual(result['status'], 'insufficient_data')
            self.assertIsNone(result['recentReturnEvidence']['mean'])
            self.assertIsNone(result['historicalSuccess']['frequency'])

    def test_unknown_completeness_or_broken_ledger_blocks_inference(self):
        for field in ['ledgerComplete', 'valuationComplete', 'cashAfter']:
            group = fixture([1000. * 1.001 ** (i + 1) for i in range(230)])
            if field == 'ledgerComplete':
                group.pop(field)
            elif field == 'valuationComplete':
                group['metrics'].pop(field)
            else:
                group['ledger'][0][field] = 100.
            result = self.evaluate(group)
            self.assertEqual(result['status'], 'insufficient_data')
            self.assertIsNone(result['historicalSuccess']['frequency'])
            self.assertIsNone(result['historicalSuccess']['interval'])

    def test_cash_and_nav_identity_must_reconcile(self):
        group = fixture([1000.] * 30)
        group['curve'][5]['cash'] = 10.
        result = self.evaluate(group)
        self.assertEqual(result['status'], 'insufficient_data')
        self.assertTrue(any('核对' in message for message in result['reasons']))

    def test_unverifiable_ledger_cannot_publish_numerical_net_return_evidence(self):
        for defect in ['incomplete', 'missing', 'amount_mismatch', 'cash_mismatch']:
            with self.subTest(defect=defect):
                group = fixture([1000. * 1.001 ** (i + 1) for i in range(230)])
                if defect == 'incomplete':
                    group['ledgerComplete'] = False
                elif defect == 'missing':
                    group.pop('ledger')
                elif defect == 'amount_mismatch':
                    group['ledger'][0]['notional'] = 900.
                else:
                    group['ledger'][0]['cashAfter'] = 10.
                result = self.evaluate(group)
                self.assertEqual(result['status'], 'insufficient_data')
                evidence = result['recentReturnEvidence']
                self.assertEqual(evidence['calendarPeriods'], 120)
                self.assertEqual(evidence['count'], 0)
                for key in ['mean', 'standardError', 'ciLow', 'ciHigh']:
                    self.assertIsNone(evidence[key])

    def test_risk_pause_remains_visible_despite_ok_group_status(self):
        group = fixture([1000.] * 30)
        group['requiresReview'] = True
        group['metrics']['riskBudgetBreached'] = True
        result = self.evaluate(group)
        self.assertTrue(result['paused'])
        self.assertEqual(result['status'], 'paused')
        self.assertTrue(any('预算' in reason for reason in result['reasons']))

    def test_curve_dates_are_not_claimed_to_prove_market_calendar_completeness(self):
        result = self.evaluate(fixture([1000.] * 30))
        self.assertFalse(result['marketCalendarVerified'])
        self.assertIn('报告曲线', result['calendarBasis'])

    def test_hac_preserves_missing_positions_instead_of_compressing_them(self):
        result = self.module._hac([1., None, None, -1., None, None, 1., None, None, -1.], 1)
        self.assertEqual(result['count'], 4)
        self.assertAlmostEqual(result['mean'], 0.)
        self.assertAlmostEqual(result['standardError'], .5)

    def test_missing_inputs_and_invalid_parameters_fail_closed_without_raising(self):
        for group in [None, {}, {'curve': None}, fixture([1000.]) | {'metrics': {'initialCapital': float('nan')}}]:
            result = self.module.evaluate_strategy(group)
            json.dumps(result, allow_nan=False)
            self.assertEqual(result['status'], 'insufficient_data')
            self.assertIsNone(result['historicalSuccess']['frequency'])
        self.assertEqual(self.module.evaluate_strategy(fixture([1000.]), horizon=0)['status'], 'insufficient_data')


if __name__ == '__main__':
    unittest.main()
