"""Behavioral tests for the independent, adjusted-unit research portfolios."""
import copy
import importlib.util
import json
import unittest
from pathlib import Path

import numpy as np
import pandas as pd

MODULE = Path(__file__).resolve().parents[1] / 'tools' / 'factor_activity_simulation.py'


class ResearchSimulationTests(unittest.TestCase):
    def setUp(self):
        self.dates = pd.bdate_range('2026-11-02', periods=16).strftime('%Y-%m-%d').tolist()
        self.frame = pd.DataFrame([
            dict(date=d, code=c, open=10., close=10., high=11., low=9., volume=10000., amount=100000.)
            for d in self.dates for c in ['000001', '000002']
        ])
        self.exposures = {'one': pd.DataFrame([[1., 0.]] * len(self.dates), index=self.dates,
                                             columns=['000001', '000002'])}
        self.base = {'one': 1.}
        self.weights = {self.dates[0]: self.base.copy()}
        self.config = {'simulation': dict(initialCapital=1000., topN=1, commissionRate=0.,
                       minCommission=0., sellTaxRate=0., slippageRate=0., riskBudget=.1,
                       riskReduceAt=.06, riskExitAt=.09, recoveryStep=.1)}

    def run_sim(self, **changes):
        self.assertTrue(MODULE.exists(), 'research simulation module has not been implemented')
        spec = importlib.util.spec_from_file_location('factor_activity_simulation', MODULE)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        args = dict(frame=self.frame, exposures=self.exposures, weights_by_date=self.weights,
                    base_weights=self.base, config=self.config, calendar=self.dates,
                    evaluation_start=self.dates[1])
        args.update(changes)
        result = module.run_comparisons(**args)
        json.dumps(result, allow_nan=False)
        return result

    def group(self, result, group_id='A'):
        return next(g for g in result['groups'] if g['id'] == group_id)

    def test_report_preserves_marked_final_positions_and_explicit_complete_ledger(self):
        group=self.group(self.run_sim())
        self.assertTrue(group['ledgerComplete'])
        self.assertEqual(len(group['finalPositions']),1)
        position=group['finalPositions'][0]
        self.assertEqual(position['code'],'000001')
        self.assertEqual(position['price'],10.)
        self.assertAlmostEqual(position['units']*position['price'],group['curve'][-1]['holdingsValue'])

    def test_missing_capital_has_no_fabricated_returns(self):
        self.config['simulation']['initialCapital'] = None
        result = self.run_sim()
        self.assertEqual(result['status'], 'needs_capital')
        self.assertEqual(len(result['groups']), 4)
        for g in result['groups']:
            self.assertIsNone(g['metrics']['totalReturn'])
            self.assertEqual(g['ledger'], [])
            self.assertEqual(g['curve'], [])

    def test_next_open_uses_previous_signal_and_never_same_day_close(self):
        self.exposures['one'].loc[self.dates[1]:, :] = [0., 1.]
        self.frame.loc[(self.frame.date == self.dates[1]) & (self.frame.code == '000001'), 'close'] = 20.
        result = self.run_sim()
        first = self.group(result)['ledger'][0]
        self.assertEqual((first['date'], first['code'], first['side']), (self.dates[1], '000001', 'buy'))
        self.assertEqual(first['price'], 10.)
        self.assertEqual(first['signalDate'], self.dates[0])
        self.assertEqual(self.group(result)['curve'][0]['nav'], 2000.)

    def test_cash_holdings_and_fees_reconcile_through_a_weekly_replacement(self):
        self.config['simulation'].update(commissionRate=.01, minCommission=2., sellTaxRate=.02, slippageRate=.01)
        self.exposures['one'].loc[self.dates[4]:, :] = [0., 1.]
        group = self.group(self.run_sim())
        cash, holdings = 1000., {}
        for trade in group['ledger']:
            expected_fee = max(2., trade['notional'] * .01)
            if trade['side'] == 'sell':
                expected_fee += trade['notional'] * .02
                cash += trade['notional'] - expected_fee
                holdings[trade['code']] = holdings.get(trade['code'], 0.) - trade['units']
                self.assertAlmostEqual(trade['price'], 9.9)
            else:
                cash -= trade['notional'] + expected_fee
                holdings[trade['code']] = holdings.get(trade['code'], 0.) + trade['units']
                self.assertAlmostEqual(trade['price'], 10.1)
            self.assertAlmostEqual(trade['fee'], expected_fee)
            self.assertAlmostEqual(trade['cashAfter'], cash)
            self.assertGreaterEqual(cash, -1e-8)
        self.assertAlmostEqual(group['metrics']['finalNav'], cash + sum(holdings.values()) * 10.)
        self.assertAlmostEqual(group['metrics']['totalFees'], sum(t['fee'] for t in group['ledger']))
        self.assertLess(group['metrics']['totalReturn'], 0.)
        for point in group['curve']:
            self.assertAlmostEqual(point['nav'], point['cash'] + point['holdingsValue'])

    def test_continuing_stock_is_not_sold_and_bought_again_each_week(self):
        result = self.run_sim()
        for g in result['groups']:
            self.assertEqual(len(g['ledger']), 1)
            self.assertEqual(g['ledger'][0]['side'], 'buy')
            self.assertGreater(g['metrics']['maxHoldingDays'], 10)

    def test_zero_volume_locked_and_missing_open_block_execution(self):
        for fields, reason in [({'volume': 0.}, 'zero_volume'),
                               ({'open': 10., 'high': 10., 'low': 10., 'close': 10.}, 'locked_bar'),
                               ({'open': np.nan}, 'missing_open')]:
            with self.subTest(reason=reason):
                frame = self.frame.copy()
                mask = (frame.date == self.dates[1]) & (frame.code == '000001')
                for key, value in fields.items():
                    frame.loc[mask, key] = value
                group = self.group(self.run_sim(frame=frame))
                self.assertFalse(any(t['date'] == self.dates[1] for t in group['ledger']))
                self.assertTrue(any(b['date'] == self.dates[1] and b['reason'] == reason for b in group['blockedOrders']))
                self.assertEqual(group['curve'][0]['cash'], 1000.)

    def test_minimum_fee_never_creates_negative_cash(self):
        self.config['simulation'].update(initialCapital=1., minCommission=5.)
        group = self.group(self.run_sim())
        self.assertEqual(group['ledger'], [])
        self.assertEqual(group['metrics']['finalNav'], 1.)
        self.assertTrue(any(b['reason'] == 'insufficient_cash' for b in group['blockedOrders']))

    def test_missing_held_close_marks_incomplete_performance_instead_of_forward_filling(self):
        self.frame.loc[(self.frame.date == self.dates[3]) & (self.frame.code == '000001'), 'close'] = np.nan
        result = self.run_sim()
        group = self.group(result)
        self.assertEqual(result['status'], 'incomplete_data')
        self.assertEqual(group['status'], 'incomplete_data')
        self.assertIsNone(group['curve'][2]['nav'])
        self.assertIsNone(group['metrics']['totalReturn'])
        self.assertIsNone(group['metrics']['maxDrawdown'])
        self.assertEqual(group['metrics']['missingValuationDays'], 1)
        self.assertTrue(any(f['date'] == self.dates[3] and f['code'] == '000001' for f in group['valuationIssues']))

    def test_four_groups_choose_and_account_independently(self):
        self.base = {'one': .5, 'two': .5}
        self.exposures['two'] = pd.DataFrame([[0., 1.]] * len(self.dates), index=self.dates,
                                             columns=['000001', '000002'])
        self.weights = {self.dates[0]: {'one': 0., 'two': .5}}
        result = self.run_sim()
        self.assertEqual([g['id'] for g in result['groups']], ['A', 'B', 'C', 'D'])
        self.assertEqual([g['ledger'][0]['code'] for g in result['groups']], ['000001', '000002', '000001', '000002'])
        result['groups'][0]['ledger'][0]['cashAfter'] = -123
        self.assertEqual(result['groups'][2]['ledger'][0]['cashAfter'], 0.)

    def test_intraday_risk_only_reduces_at_next_open_and_recovery_is_weekly(self):
        # Tuesday entry; Wednesday close loses 7%; Thursday executes the risk reduction.
        self.frame.loc[(self.frame.date >= self.dates[2]) & (self.frame.code == '000001'), ['open', 'close']] = 9.3
        group = self.group(self.run_sim())
        sells = [t for t in group['ledger'] if t['side'] == 'sell']
        self.assertEqual(sells[0]['date'], self.dates[3])
        self.assertEqual(sells[0]['signalDate'], self.dates[2])
        self.assertIn('risk', sells[0]['reason'])
        self.assertLessEqual(group['curve'][2]['exposure'], .5 + 1e-9)
        # Prices recover on Friday; restoration waits for Monday-close review, Tuesday open.
        frame = self.frame.copy()
        frame.loc[(frame.date >= self.dates[4]) & (frame.code == '000001'), ['open', 'close']] = 10.
        group = self.group(self.run_sim(frame=frame))
        later_buys = [t for t in group['ledger'] if t['side'] == 'buy' and t['date'] > self.dates[1]]
        self.assertTrue(later_buys)
        self.assertEqual(later_buys[0]['date'], self.dates[6])
        self.assertLessEqual(group['curve'][5]['targetExposure'], .6 + 1e-9)

    def test_risk_exit_is_common_and_blocked_sale_can_breach_budget(self):
        self.frame.loc[(self.frame.date >= self.dates[2]) & (self.frame.code == '000001'), ['open', 'close']] = 8.
        self.frame.loc[(self.frame.date >= self.dates[3]) & (self.frame.code == '000001'), 'volume'] = 0.
        result = self.run_sim()
        for group in result['groups']:
            self.assertTrue(group['metrics']['riskBudgetBreached'])
            self.assertTrue(any(b['side'] == 'sell' and b['reason'] == 'zero_volume' for b in group['blockedOrders']))
            self.assertEqual(group['curve'][2]['targetExposure'], 0.)
            self.assertGreater(group['curve'][2]['exposure'], 0.)

    def test_future_weights_and_future_exposures_do_not_change_prefix(self):
        before = self.run_sim()
        changed_weights = copy.deepcopy(self.weights)
        changed_weights[self.dates[10]] = {'one': 0.}
        changed_exposures = {k: v.copy() for k, v in self.exposures.items()}
        changed_exposures['one'].loc[self.dates[10]:, :] = [0., 1.]
        after = self.run_sim(exposures=changed_exposures, weights_by_date=changed_weights)
        for left, right in zip(before['groups'], after['groups']):
            self.assertEqual(left['curve'][:9], right['curve'][:9])
            self.assertEqual([t for t in left['ledger'] if t['date'] < self.dates[10]],
                             [t for t in right['ledger'] if t['date'] < self.dates[10]])

    def test_risk_order_retries_after_missing_open_without_waiting_another_week(self):
        self.frame.loc[(self.frame.date >= self.dates[2]) & (self.frame.code == '000001'), ['open', 'close', 'low']] = [8., 8., 7.]
        self.frame.loc[(self.frame.date == self.dates[3]) & (self.frame.code == '000001'), 'open'] = np.nan
        group = self.group(self.run_sim())
        sells = [trade for trade in group['ledger'] if trade['side'] == 'sell']
        self.assertTrue(sells)
        self.assertEqual(sells[0]['date'], self.dates[4])
        self.assertEqual(sells[0]['signalDate'], self.dates[2])

    def test_monday_closing_weight_update_executes_tuesday_open(self):
        self.base = {'one': .5, 'two': .5}
        self.exposures['two'] = pd.DataFrame([[0., 1.]] * len(self.dates), index=self.dates,
                                             columns=['000001', '000002'])
        self.weights = {self.dates[0]: {'one': .5, 'two': 0.},
                        self.dates[5]: {'one': 0., 'two': .5}}
        group = self.group(self.run_sim(), 'B')
        replacement = next(trade for trade in group['ledger'] if trade['code'] == '000002')
        self.assertEqual(replacement['date'], self.dates[6])
        self.assertEqual(replacement['signalDate'], self.dates[5])

    def test_dynamic_position_reduces_before_common_warning_threshold(self):
        self.frame.loc[(self.frame.date >= self.dates[2]) & (self.frame.code == '000001'), ['open', 'close']] = 9.8
        result = self.run_sim()
        self.assertEqual(self.group(result, 'A')['curve'][2]['exposure'], 1.)
        self.assertAlmostEqual(self.group(result, 'C')['curve'][2]['exposure'], .8)
        self.assertTrue(any(t['side'] == 'sell' for t in self.group(result, 'C')['ledger']))
        self.assertFalse(any(t['side'] == 'sell' for t in self.group(result, 'A')['ledger']))

    def test_no_future_weight_fallback_or_missing_factor_renormalization(self):
        self.weights = {self.dates[5]: {'one': 1.}}
        result = self.run_sim()
        self.assertEqual(self.group(result, 'B')['curve'][0]['nav'], 1000.)
        self.assertEqual(self.group(result, 'B')['curve'][0]['exposure'], 0.)
        self.assertTrue(self.group(result, 'A')['ledger'])
        self.base = {'one': .5, 'missing': .5}
        self.weights = {self.dates[0]: self.base.copy()}
        for group in self.run_sim()['groups']:
            self.assertEqual(group['ledger'], [])
            self.assertEqual(group['curve'][0]['exposure'], 0.)

    def test_extreme_price_does_not_emit_infinite_order_sizes(self):
        mask = self.frame.code == '000001'
        self.frame.loc[mask, ['open', 'close', 'high', 'low']] = [1e-320, 1e-320, 2e-320, 5e-321]
        result = self.run_sim()
        for group in result['groups']:
            self.assertEqual(group['ledger'], [])
            self.assertTrue(any(b['reason'] == 'invalid_order_size' for b in group['blockedOrders']))

    def test_overflowing_holding_valuation_is_flagged_as_incomplete(self):
        self.frame.loc[(self.frame.date == self.dates[2]) & (self.frame.code == '000001'), 'close'] = 1e308
        result = self.run_sim()
        self.assertEqual(result['status'], 'incomplete_data')
        self.assertIsNone(self.group(result)['curve'][1]['nav'])

    def test_exit_latches_review_requirement_without_resetting_high_water(self):
        mask = (self.frame.date >= self.dates[2]) & (self.frame.code == '000001')
        self.frame.loc[mask, ['open', 'close', 'low']] = [9., 9., 8.]
        # A later market recovery cannot repair the NAV of a portfolio already in cash.
        self.frame.loc[(self.frame.date >= self.dates[5]) & (self.frame.code == '000001'), ['open', 'close', 'high']] = [12., 12., 13.]
        result = self.run_sim()
        self.assertTrue(result['requiresReview'])
        for group in result['groups']:
            self.assertTrue(group['requiresReview'])
            self.assertEqual(group['riskRecovery']['status'], 'requires_review')
            self.assertEqual(group['riskRecovery']['latchedAt'], self.dates[3])
            self.assertFalse(any(t['side'] == 'buy' and t['date'] > self.dates[1] for t in group['ledger']))
            self.assertEqual(group['curve'][-1]['targetExposure'], 0.)
            self.assertAlmostEqual(group['curve'][-1]['drawdown'], .1)

    def test_cash_portfolio_can_probe_only_after_weekly_market_repair(self):
        self.dates = pd.bdate_range('2026-11-02', periods=36).strftime('%Y-%m-%d').tolist()
        self.frame = pd.DataFrame([
            dict(date=d, code=c, open=10., close=10., high=12., low=8., volume=10000., amount=100000.)
            for d in self.dates for c in ['000001', '000002']
        ])
        self.exposures = {'one': pd.DataFrame([[1., 0.]] * len(self.dates), index=self.dates,
                                             columns=['000001', '000002'])}
        self.weights = {self.dates[0]: self.base.copy()}
        self.frame.loc[(self.frame.date >= self.dates[2]) & (self.frame.code == '000001'), ['open', 'close']] = 9.05
        self.frame.loc[self.frame.date >= self.dates[22], ['open', 'close']] = 11.
        result = self.run_sim()
        for group in result['groups']:
            later_buys = [trade for trade in group['ledger'] if trade['side'] == 'buy' and trade['date'] > self.dates[1]]
            self.assertTrue(later_buys)
            self.assertEqual(later_buys[0]['date'], self.dates[26])
            self.assertEqual(later_buys[0]['signalDate'], self.dates[25])
            self.assertAlmostEqual(group['curve'][25]['exposure'], .05)
            self.assertAlmostEqual(group['curve'][25]['drawdown'], .095)
            self.assertEqual(group['curve'][23]['targetExposure'], 0.)
            self.assertEqual(group['riskRecovery']['status'], 'probing')
            self.assertTrue(any(d['reason'] == 'weekly_recovery_probe' for d in group['decisions']))

    def test_incomplete_market_repair_window_cannot_authorize_exit_recovery(self):
        self.dates = pd.bdate_range('2026-11-02', periods=36).strftime('%Y-%m-%d').tolist()
        self.frame = pd.DataFrame([
            dict(date=d, code=c, open=10., close=10., high=12., low=8., volume=10000., amount=100000.)
            for d in self.dates for c in ['000001', '000002']
        ])
        self.exposures = {'one': pd.DataFrame([[1., 0.]] * len(self.dates), index=self.dates,
                                             columns=['000001', '000002'])}
        self.weights = {self.dates[0]: self.base.copy()}
        self.frame.loc[(self.frame.date >= self.dates[2]) & (self.frame.code == '000001'), ['open', 'close']] = 9.05
        self.frame.loc[self.frame.date >= self.dates[22], ['open', 'close']] = 11.
        self.frame.loc[(self.frame.date == self.dates[20]) & (self.frame.code == '000002'), 'close'] = np.nan
        for group in self.run_sim()['groups']:
            self.assertFalse(any(t['side'] == 'buy' and t['date'] > self.dates[1] for t in group['ledger']))
            self.assertEqual(group['riskRecovery']['status'], 'waiting_market_repair')

    def test_first_exit_is_executed_before_any_later_weekly_probe(self):
        self.dates = pd.bdate_range('2026-11-02', periods=40).strftime('%Y-%m-%d').tolist()
        self.frame = pd.DataFrame([
            dict(date=d, code=c, open=10. if c == '000001' else 10. + i * .3,
                 close=10. if c == '000001' else 10. + i * .3,
                 high=30., low=8., volume=10000., amount=100000.)
            for i, d in enumerate(self.dates) for c in ['000001', '000002']
        ])
        self.exposures = {'one': pd.DataFrame([[1., 0.]] * len(self.dates), index=self.dates,
                                             columns=['000001', '000002'])}
        self.weights = {self.dates[0]: self.base.copy()}
        self.frame.loc[(self.frame.date >= self.dates[25]) & (self.frame.code == '000001'), ['open', 'close']] = 9.05
        for group in self.run_sim(evaluation_start=self.dates[21])['groups']:
            exit_point = next(point for point in group['curve'] if point['date'] == self.dates[26])
            self.assertEqual(exit_point['targetExposure'], 0.)
            self.assertEqual(exit_point['exposure'], 0.)
            self.assertFalse(any(t['side'] == 'buy' and t['date'] == self.dates[26] for t in group['ledger']))

    def test_future_codes_do_not_change_historical_market_repair_or_recovery(self):
        self.dates = pd.bdate_range('2026-11-02', periods=36).strftime('%Y-%m-%d').tolist()
        self.frame = pd.DataFrame([
            dict(date=d, code=c, open=10., close=10., high=12., low=8., volume=10000., amount=100000.)
            for d in self.dates for c in ['000001', '000002']
        ])
        self.exposures = {'one': pd.DataFrame([[1., 0.]] * len(self.dates), index=self.dates,
                                             columns=['000001', '000002'])}
        self.weights = {self.dates[0]: self.base.copy()}
        self.frame.loc[(self.frame.date >= self.dates[2]) & (self.frame.code == '000001'), ['open', 'close']] = 9.05
        self.frame.loc[self.frame.date >= self.dates[22], ['open', 'close']] = 11.
        self.config['asOf'] = self.dates[30]
        baseline = self.run_sim()
        for first_seen in (self.dates[10], self.dates[35]):
            with self.subTest(first_seen=first_seen):
                future_row = pd.DataFrame([dict(date=first_seen, code='000003', open=10., close=10.,
                                                high=12., low=8., volume=10000., amount=100000.)])
                changed = self.run_sim(frame=pd.concat([self.frame, future_row], ignore_index=True))
                for before, after in zip(baseline['groups'], changed['groups']):
                    self.assertEqual(before['curve'], after['curve'])
                    self.assertEqual(before['decisions'], after['decisions'])
                    self.assertEqual(before['ledger'], after['ledger'])

    def test_blocked_exit_must_fully_liquidate_before_a_later_week_can_probe(self):
        self.dates = pd.bdate_range('2026-11-02', periods=40).strftime('%Y-%m-%d').tolist()
        self.frame = pd.DataFrame([
            dict(date=d, code=c, open=10. if c == '000001' else 10. + i * .3,
                 close=10. if c == '000001' else 10. + i * .3,
                 high=30., low=8., volume=10000., amount=100000.)
            for i, d in enumerate(self.dates) for c in ['000001', '000002']
        ])
        self.exposures = {'one': pd.DataFrame([[1., 0.]] * len(self.dates), index=self.dates,
                                             columns=['000001', '000002'])}
        self.weights = {self.dates[0]: self.base.copy()}
        self.frame.loc[(self.frame.date >= self.dates[25]) & (self.frame.code == '000001'), ['open', 'close']] = 9.05
        blocked = self.frame.code.eq('000001') & self.frame.date.between(self.dates[26], self.dates[30])
        self.frame.loc[blocked, 'volume'] = 0.
        for group in self.run_sim(evaluation_start=self.dates[21])['groups']:
            by_day = {point['date']: point for point in group['curve']}
            self.assertEqual(by_day[self.dates[31]]['targetExposure'], 0.)
            self.assertEqual(by_day[self.dates[31]]['exposure'], 0.)
            exit_sells = [trade for trade in group['ledger'] if trade['side'] == 'sell' and trade['date'] <= self.dates[31]]
            self.assertEqual(len(exit_sells), 1)
            self.assertAlmostEqual(exit_sells[0]['units'], 100.)
            self.assertEqual(group['riskRecovery']['exitCompletedAt'], self.dates[31])
            later_buys = [trade for trade in group['ledger'] if trade['side'] == 'buy' and trade['date'] > self.dates[21]]
            self.assertEqual(later_buys[0]['date'], self.dates[36])

    def test_risk_exit_sells_priced_holding_while_other_open_is_missing(self):
        self.config['simulation']['topN'] = 2
        self.frame.loc[self.frame.date >= self.dates[2], ['open', 'close', 'low']] = [9.05, 9.05, 8.]
        self.frame.loc[(self.frame.date == self.dates[3]) & (self.frame.code == '000001'), 'open'] = np.nan
        for group in self.run_sim()['groups']:
            first_exit_sells = [trade for trade in group['ledger'] if trade['side'] == 'sell' and trade['date'] == self.dates[3]]
            self.assertEqual([trade['code'] for trade in first_exit_sells], ['000002'])
            self.assertAlmostEqual(first_exit_sells[0]['units'], 50.)
            self.assertAlmostEqual(first_exit_sells[0]['cashAfter'], 452.5)
            deferred = [trade for trade in group['ledger'] if trade['side'] == 'sell' and trade['code'] == '000001']
            self.assertEqual(deferred[0]['date'], self.dates[4])
            self.assertAlmostEqual(deferred[0]['units'], 50.)
            self.assertEqual(group['riskRecovery']['exitCompletedAt'], self.dates[4])
            self.assertFalse(any(trade['side'] == 'buy' and trade['date'] > self.dates[1] for trade in group['ledger']))
            self.assertTrue(any(order['code'] == '000001' and order['reason'] == 'missing_open'
                                for order in group['blockedOrders']))

    def test_disclosure_identifies_research_units_and_no_exact_execution_claim(self):
        result = self.run_sim()
        self.assertEqual(result['mode'], 'adjusted_unit_research')
        self.assertFalse(result['strictExecutionValidated'])
        self.assertTrue(result['limitations'])


if __name__ == '__main__':
    unittest.main()
