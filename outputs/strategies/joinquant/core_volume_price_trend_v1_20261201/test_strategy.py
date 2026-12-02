"""离线接口契约与原信号回归；不作为聚宽平台实测或回测业绩。"""
import bisect
import builtins
import hashlib
import importlib.util
import json
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import pandas as pd

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
sys.modules.setdefault('jqdata', types.ModuleType('jqdata'))
spec = importlib.util.spec_from_file_location('exported_joinquant_core_strategy', HERE / 'strategy.py')
strategy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(strategy)


def jq(code):
    number = code.split('.')[-1] if '.' in code else code
    return number + ('.XSHG' if number.startswith('6') else '.XSHE')


def context(day, positions=None):
    return types.SimpleNamespace(
        current_dt=pd.Timestamp(day),
        portfolio=types.SimpleNamespace(total_value=1000000.0, available_cash=1000000.0,
                                        positions={} if positions is None else positions),
    )


def quote(price=10.0, paused=False, is_st=False):
    return types.SimpleNamespace(day_open=price, high_limit=11.0, low_limit=9.0, paused=paused, is_st=is_st)


class HistoricalProvider:
    """仅将已固定的本地行情快照转换成聚宽接口形状，不模拟聚宽撮合。"""
    def __init__(self, data, day):
        self.data, self.day, self.calls, self.cache = data, day, [], {}

    def get_index_stocks(self, index, date=None):
        self.calls.append(('members', date))
        assert date == self.day
        return [jq(row['code']) for row in self.data['memberships'][str(date)]['members']]

    def get_all_securities(self, types=None, date=None):
        self.calls.append(('securities', date))
        assert date == self.day
        return pd.DataFrame.from_dict({jq(code): {'start_date': stock['ipoDate']}
                                       for code, stock in self.data['stocks'].items()}, orient='index')

    def get_extras(self, info, codes, start_date=None, end_date=None, df=True):
        self.calls.append(('st', end_date))
        assert start_date == end_date == self.day
        result = {}
        for code in codes:
            rows = self.data['stocks'][code[:6]]['bars']
            row = next(row for row in rows if row['date'] == str(end_date))
            result[code] = [row['isST'] == '1']
        return pd.DataFrame(result, index=[pd.Timestamp(end_date)])

    def get_current_data(self):
        self.calls.append(('current_st', self.day))
        result = {}
        for code, stock in self.data['stocks'].items():
            row = next(row for row in stock['bars'] if row['date'] == str(self.day))
            result[jq(code)] = quote(is_st=row['isST'] == '1')
        return result

    def get_trade_days(self, end_date=None, count=None):
        self.calls.append(('calendar', end_date))
        assert end_date == self.day
        return [pd.Timestamp(day).date() for day in self.data['calendar'] if day <= str(end_date)][-count:]

    def get_price(self, codes, end_date=None, count=None, fq=None, **kwargs):
        self.calls.append(('price', end_date))
        assert end_date == self.day
        if fq not in self.cache:
            records = []
            for code, stock in self.data['stocks'].items():
                events = sorted(stock['adjustments'], key=lambda row: row['dividOperateDate'])
                dates = [row['dividOperateDate'] for row in events]

                def factor(day):
                    index = bisect.bisect_right(dates, day) - 1
                    return float(events[index]['backAdjustFactor']) if index >= 0 else 1.0

                anchor = factor(str(self.day))
                bars = [row for row in stock['bars'] if row['date'] <= str(self.day)][-strategy.HISTORY_BARS:]
                for row in bars:
                    ratio = factor(row['date']) / anchor if fq == 'pre' else 1.0
                    item = {'time': pd.Timestamp(row['date']), 'code': jq(code),
                            'paused': int(row['tradestatus'] == '0')}
                    for key in ['open', 'high', 'low', 'close']:
                        item[key] = float(row[key]) * ratio
                    item['volume'] = float(row['volume'] or 0) / ratio
                    item['money'] = float(row['amount'] or 0)
                    records.append(item)
            self.cache[fq] = pd.DataFrame(records)
        result = self.cache[fq]
        result = result[result['code'].isin(codes)]
        dates = [pd.Timestamp(day) for day in self.data['calendar'] if day <= str(end_date)][-count:]
        # 模拟聚宽多证券日线对齐：IPO之前存在整行NaN，而非仅返回已有上市日。
        grid = pd.MultiIndex.from_product([codes, dates], names=['code', 'time'])
        return result.set_index(['code', 'time']).reindex(grid).reset_index()

    def patches(self, module=None):
        module = strategy if module is None else module
        return patch.multiple(module, create=True, get_index_stocks=self.get_index_stocks,
                              get_all_securities=self.get_all_securities, get_extras=self.get_extras,
                              get_current_data=self.get_current_data,
                              get_trade_days=self.get_trade_days, get_price=self.get_price)


class StrategyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.report = json.loads((ROOT / 'outputs/core-backtest/runs' / strategy.SOURCE_RUN_ID / 'result.json').read_text(encoding='utf-8'))
        snapshot_id = cls.report['provenance']['snapshotId']
        cls.data = json.loads((ROOT / 'outputs/core-backtest/snapshots' / snapshot_id / 'data.json').read_text(encoding='utf-8'))

    def setUp(self):
        strategy.g = types.SimpleNamespace(
            session_index=1, pending={}, submitted=[], last_close=None, last_open=None,
            overnight_quantities={}, last_selected_count=0, session_st=None,
        )
        strategy.log = types.SimpleNamespace(info=lambda *args: None, set_level=lambda *args: None)

    def test_embedded_factor_formula_matches_source_hash_exactly(self):
        copied = (HERE / 'source-factor-formula.py').read_text(encoding='utf-8')
        text = (HERE / 'strategy.py').read_text(encoding='utf-8')
        embedded = text.split('# ORIGINAL_FACTOR_FORMULA_BEGIN\n', 1)[1].split('\n# ORIGINAL_FACTOR_FORMULA_END', 1)[0]
        self.assertEqual(embedded, copied)
        self.assertEqual(hashlib.sha256(embedded.encode()).hexdigest(), strategy.SOURCE_FORMULA_SHA256)
        self.assertNotIn('future_return', embedded)
        self.assertNotIn('shift(-', text)

    def test_rebuilt_factors_and_top30_match_both_original_signal_days(self):
        for signal in self.report['signals']:
            with self.subTest(day=signal['date']):
                day = pd.Timestamp(signal['date']).date()
                provider = HistoricalProvider(self.data, day)
                with provider.patches():
                    strategy._capture_session_st(context(day))
                    codes, history, raw = strategy.load_signal_inputs(day)
                    factors = strategy.calculate_original_factors(history, {pd.Timestamp(day): set(codes)})
                    expected = pd.DataFrame([{'code': jq(row['code']), **row['values']}
                                             for row in self.data['factors'][str(day)]['rows']]).set_index('code')
                    actual = factors.set_index('code')
                    keys = list(strategy.FACTOR_WEIGHTS)
                    np.testing.assert_allclose(actual.loc[expected.index, keys].values.astype(float),
                                               expected[keys].values.astype(float), atol=1e-12, rtol=1e-12)
                    ranked = strategy.rank_candidates(factors)
                    self.assertEqual(list(ranked.head(30)['code']), [jq(code) for code in signal['selectedCodes']])
                    expected_scores = {jq(row['code']): row['score'] for row in signal['scores']}
                    for row in ranked.to_dict('records'):
                        self.assertAlmostEqual(row['score'], expected_scores[row['code']], places=12)
                self.assertTrue(provider.calls)
                self.assertTrue(all(date == day for _, date in provider.calls))

    def test_first_signal_target_quantities_match_saved_original_orders(self):
        day = pd.Timestamp('2026-11-02').date()
        provider = HistoricalProvider(self.data, day)
        with provider.patches():
            strategy._capture_session_st(context(day))
            selected, plan, candidate_count = strategy.build_signal(context(day), day)
        orders = [row for row in self.report['orders'] if row['signalDate'] == str(day)]
        self.assertEqual(set(plan), {jq(row['code']) for row in orders})
        for row in orders:
            self.assertEqual(plan[jq(row['code'])]['remaining'], row['quantity'])
            self.assertEqual(plan[jq(row['code'])]['daily_cap'], row['dailyQuantityCap'])

    def test_native_initialization_fee_mapping_and_two_sided_slippage(self):
        options, costs, slips, schedules = {}, [], [], []
        with patch.multiple(strategy, create=True,
                            set_benchmark=lambda code: None,
                            set_option=lambda key, value: options.update({key: value}),
                            OrderCost=lambda **kwargs: kwargs,
                            set_order_cost=lambda value, **kwargs: costs.append(value),
                            PriceRelatedSlippage=lambda value: value,
                            set_slippage=lambda value, **kwargs: slips.append(value),
                            run_daily=lambda func, **kwargs: schedules.append((func.__name__, kwargs['time']))):
            strategy.initialize(context('2026-11-02'))
        self.assertTrue(options['avoid_future_data'])
        self.assertTrue(options['use_real_price'])
        self.assertEqual(costs[0]['open_tax'], 0.00001)
        self.assertAlmostEqual(costs[0]['close_tax'], 0.00051)
        self.assertEqual(costs[0]['min_commission'], 5)
        self.assertEqual(slips, [0.001])
        self.assertEqual(schedules, [('market_open', '09:30'), ('market_close', '15:30')])

    def test_first_day_has_no_trade_and_rebalance_is_every_five_sessions(self):
        signal_days, trade_days, st_days, orders = [], [], [], {}
        strategy.g.session_index = 0

        def signal(ctx, day):
            signal_days.append(str(day))
            return ['600000.XSHG'], {'600000.XSHG': {'remaining': 100, 'daily_cap': 100,
                                                    'signal_date': str(day)}}, 1

        def native_order(code, amount):
            trade_days.append(ctx.current_dt.date().isoformat())
            item = types.SimpleNamespace(order_id=str(len(orders) + 1), filled=abs(amount))
            orders[item.order_id] = item
            return item

        with patch.multiple(strategy, create=True, build_signal=signal, order=native_order,
                            _capture_session_st=lambda ctx: st_days.append(ctx.current_dt.date().isoformat()),
                            get_current_data=lambda: {'600000.XSHG': quote()}, get_open_orders=lambda: {},
                            get_orders=lambda: orders, record=lambda **kwargs: None):
            for day in self.data['calendar']:
                if '2026-11-02' <= day <= '2026-11-13':
                    ctx = context(day)
                    strategy.market_open(ctx)
                    strategy.market_close(ctx)
        self.assertEqual(signal_days, ['2026-11-02', '2026-11-09'])
        self.assertEqual(st_days, signal_days)
        self.assertEqual(trade_days, ['2026-11-03', '2026-11-10'])
        self.assertEqual(strategy.g.session_index, 10)

    def test_missing_after_close_extras_does_not_replace_same_day_open_st(self):
        day = pd.Timestamp('2026-11-02').date()
        provider = HistoricalProvider(self.data, day)
        first_code = jq(self.data['memberships'][str(day)]['members'][0]['code'])
        missing_extras = pd.DataFrame({first_code: [np.nan]}, index=[pd.Timestamp(day)])
        with provider.patches(), patch.object(strategy, 'get_extras', return_value=missing_extras) as extras:
            strategy._capture_session_st(context(day))
            codes, history, raw = strategy.load_signal_inputs(day)
        extras.assert_not_called()
        self.assertEqual(strategy.g.session_st['date'], '2026-11-02')
        self.assertEqual(len(strategy.g.session_st['flags']), 300)
        self.assertEqual(len(codes), len(self.data['factors'][str(day)]['codes']))

    def test_actual_st_stock_is_still_filtered_without_dropping_other_members(self):
        day = pd.Timestamp('2026-11-02').date()
        provider = HistoricalProvider(self.data, day)
        first_code = jq(self.data['memberships'][str(day)]['members'][0]['code'])
        with provider.patches():
            strategy._capture_session_st(context(day))
            original_count = sum(not flag for flag in strategy.g.session_st['flags'].values())
            self.assertFalse(strategy.g.session_st['flags'][first_code])
            strategy.g.session_st['flags'][first_code] = True
            codes, history, raw = strategy.load_signal_inputs(day)
        self.assertNotIn(first_code, codes)
        self.assertEqual(len(codes), original_count - 1)

    def test_old_or_incomplete_st_snapshot_is_rejected_and_pending_plan_survives(self):
        day = pd.Timestamp('2026-11-02').date()
        provider = HistoricalProvider(self.data, day)
        plan = {'600000.XSHG': {'remaining': 100, 'daily_cap': 100, 'signal_date': '2026-10-30'}}
        strategy.g.pending = plan.copy()
        with provider.patches():
            strategy._capture_session_st(context(day))
            snapshot = strategy.g.session_st
            strategy.g.session_st = dict(snapshot, date='2026-10-30')
            with self.assertRaisesRegex(ValueError, '开盘 ST 快照'):
                strategy.load_signal_inputs(day)
            strategy.g.session_st = dict(snapshot, flags={})
            with self.assertRaisesRegex(ValueError, '开盘 ST 快照'):
                strategy.load_signal_inputs(day)
        self.assertEqual(strategy.g.pending, plan)

    def test_unknown_open_st_is_not_treated_as_false(self):
        code = '600000.XSHG'
        with patch.multiple(strategy, create=True, _index_members=lambda day: [code],
                            get_current_data=lambda: {code: quote(is_st=None)}):
            with self.assertRaisesRegex(ValueError, '开盘 ST 状态无效'):
                strategy._capture_session_st(context('2026-11-02'))
        self.assertIsNone(strategy.g.session_st)

    def test_index_provider_may_return_299_or_301_members_without_truncation(self):
        day = pd.Timestamp('2026-11-02').date()
        for count in [299, 300, 301]:
            codes = ['%06d.XSHG' % index for index in range(count)]
            with self.subTest(count=count), patch.object(strategy, 'get_index_stocks', return_value=list(reversed(codes)), create=True):
                actual = strategy._index_members(day)
            self.assertEqual(actual, codes)
            self.assertEqual(len(actual), count)

    def test_member_gate_keeps_original_minimum_and_rejects_duplicates(self):
        day = pd.Timestamp('2026-11-02').date()
        cases = [([], 'JQ_MEMBERS_TOO_SMALL'),
                 (['%06d.XSHG' % index for index in range(79)], 'JQ_MEMBERS_TOO_SMALL'),
                 (['600000.XSHG'] * 300, 'JQ_MEMBERS_DUPLICATE'),
                 (None, 'JQ_MEMBERS_INVALID'), ('600000.XSHG', 'JQ_MEMBERS_INVALID')]
        for codes, error in cases:
            with self.subTest(error=error, count=None if codes is None else len(codes)):
                with patch.object(strategy, 'get_index_stocks', return_value=codes, create=True):
                    with self.assertRaisesRegex(ValueError, error) as raised:
                        strategy._index_members(day)
                self.assertIn('2026-11-02', str(raised.exception))
                self.assertIn(strategy.COMPATIBILITY_VERSION, str(raised.exception))

    def test_non_300_member_day_can_capture_st_and_build_same_formula_signal(self):
        day = pd.Timestamp('2026-11-02').date()
        provider = HistoricalProvider(self.data, day)
        members = provider.get_index_stocks(strategy.INDEX_CODE, date=day)[1:]
        with provider.patches(), patch.object(strategy, 'get_index_stocks', return_value=members):
            strategy._capture_session_st(context(day))
            eligible, history, raw = strategy.load_signal_inputs(day)
            selected, plan, count = strategy.build_signal(context(day), day)
        self.assertEqual(len(strategy.g.session_st['members']), 299)
        self.assertEqual(len(strategy.g.session_st['flags']), 299)
        self.assertLessEqual(len(selected), 30)
        self.assertTrue(set(selected).issubset(set(members)))
        self.assertEqual(set(eligible), set(members))

    def test_300_byte_string_members_reproduce_reported_type_gate_and_are_accepted(self):
        day = pd.Timestamp('2026-11-02').date()
        expected = ['%06d.XSHG' % index for index in range(300)]
        returned = [code.encode('ascii') for code in reversed(expected)]
        self.assertTrue(any(not isinstance(code, str) for code in returned))
        with patch.object(strategy, 'get_index_stocks', return_value=returned, create=True):
            self.assertEqual(strategy._index_members(day), expected)

    def test_numpy_and_wrapped_text_codes_keep_exact_security_identity(self):
        class TextCode:
            def __str__(self):
                return '600000.XSHG'

        samples = ['600000.XSHG', b'600000.XSHG', bytearray(b'600000.XSHG'),
                   np.bytes_('600000.XSHG'), np.str_('600000.XSHG'), TextCode()]
        for value in samples:
            with self.subTest(value_type=type(value).__name__):
                self.assertEqual(strategy._normalise_security_code(value), '600000.XSHG')

    def test_code_normalization_rejects_missing_values_and_never_guesses_exchange(self):
        for value in [None, np.nan, 600000, '600000', 'sh.600000', '', b'600000.XXXXXX',
                      '600000.XSHG.extra', ('600000.XSHG',), b'\xff600000.XSHG']:
            with self.subTest(value=repr(value)):
                with self.assertRaisesRegex(ValueError, 'JQ_CODE_'):
                    strategy._normalise_security_code(value)

    def test_duplicate_security_after_bytes_decoding_is_still_rejected(self):
        day = pd.Timestamp('2026-11-02').date()
        members = ['%06d.XSHG' % index for index in range(299)] + [b'000000.XSHG']
        with patch.object(strategy, 'get_index_stocks', return_value=members, create=True):
            with self.assertRaisesRegex(ValueError, 'JQ_MEMBERS_DUPLICATE'):
                strategy._index_members(day)

    def test_byte_identifiers_across_api_boundaries_preserve_original_top30_and_targets(self):
        day = pd.Timestamp('2026-11-02').date()
        provider = HistoricalProvider(self.data, day)

        def byte_members(index, date=None):
            return [code.encode('ascii') for code in provider.get_index_stocks(index, date=date)]

        def byte_securities(**kwargs):
            frame = provider.get_all_securities(**kwargs)
            frame.index = [code.encode('ascii') for code in frame.index]
            return frame

        def byte_price(codes, **kwargs):
            frame = provider.get_price(codes, **kwargs)
            frame['code'] = frame['code'].map(lambda code: code.encode('ascii'))
            return frame

        with provider.patches(), patch.multiple(strategy, get_index_stocks=byte_members,
                                               get_all_securities=byte_securities, get_price=byte_price):
            strategy._capture_session_st(context(day))
            selected, plan, count = strategy.build_signal(context(day), day)
        expected = self.report['signals'][0]['selectedCodes']
        self.assertEqual(selected, [jq(code) for code in expected])
        for row in self.report['orders']:
            if row['signalDate'] == str(day):
                self.assertEqual(plan[jq(row['code'])]['remaining'], row['quantity'])

    def _load_with_numpy_exports(self, filename='strategy.py'):
        polluted = types.ModuleType('jqdata')
        exports = {'any': np.any, 'all': np.all, 'min': np.min, 'max': np.max,
                   'sum': np.sum, 'abs': np.abs, 'round': np.round, 'str': np.str_,
                   'bool': np.bool_, 'int': np.int64, 'float': np.float64}
        polluted.__all__ = list(exports)
        for name, value in exports.items():
            setattr(polluted, name, value)
        isolated_spec = importlib.util.spec_from_file_location('isolated_polluted_import_strategy', HERE / filename)
        module = importlib.util.module_from_spec(isolated_spec)
        with patch.dict(sys.modules, {'jqdata': polluted}):
            isolated_spec.loader.exec_module(module)
        module.g = types.SimpleNamespace(session_index=0, pending={}, submitted=[], last_close=None,
                                         last_open=None, overnight_quantities={}, last_selected_count=0,
                                         session_st=None)
        module.log = types.SimpleNamespace(info=lambda *args: None, set_level=lambda *args: None)
        return module

    def test_archived_r4_reproduces_exact_reported_error_when_numpy_any_is_imported(self):
        module = self._load_with_numpy_exports('strategy_joinquant_compat_r4.py')
        self.assertIs(module.any, np.any)
        with self.assertRaisesRegex(ValueError, 'JQ_CODE_FORMAT') as error:
            module._normalise_security_code('000001.XSHE')
        self.assertIn("文本='000001.XSHE'", str(error.exception))
        module.any = builtins.any
        self.assertEqual(module._normalise_security_code('000001.XSHE'), '000001.XSHE')

    def test_current_export_pins_native_builtins_after_polluted_wildcard_import(self):
        module = self._load_with_numpy_exports()
        for name in ['any', 'all', 'min', 'max', 'sum', 'abs', 'round', 'str', 'bool', 'int', 'float']:
            self.assertIs(getattr(module, name), getattr(builtins, name), name)
        self.assertFalse(module.any(False for _ in range(300)))
        self.assertEqual(module.max(5, 125), 125)
        self.assertEqual(module.min(30, 20), 20)
        self.assertEqual(module._normalise_security_code('000001.XSHE'), '000001.XSHE')
        codes = ['%06d.XSHG' % index for index in range(300)]
        module.get_index_stocks = lambda index, date=None: codes
        self.assertEqual(module._index_members(pd.Timestamp('2026-11-02').date()), codes)

    def test_full_factor_and_target_pipeline_matches_source_under_numpy_exports(self):
        module = self._load_with_numpy_exports()
        for signal in self.report['signals']:
            day = pd.Timestamp(signal['date']).date()
            provider = HistoricalProvider(self.data, day)
            with self.subTest(day=str(day)), provider.patches(module):
                module._capture_session_st(context(day))
                eligible, history, raw = module.load_signal_inputs(day)
                factors = module.calculate_original_factors(history, {pd.Timestamp(day): set(eligible)})
                expected = pd.DataFrame([{'code': jq(row['code']), **row['values']}
                                         for row in self.data['factors'][str(day)]['rows']]).set_index('code')
                actual = factors.set_index('code')
                keys = list(module.FACTOR_WEIGHTS)
                np.testing.assert_allclose(actual.loc[expected.index, keys].values.astype(float),
                                           expected[keys].values.astype(float), atol=1e-12, rtol=1e-12)
                selected, plan, count = module.build_signal(context(day), day)
                self.assertEqual(selected, [jq(code) for code in signal['selectedCodes']])
                if str(day) == '2026-11-02':
                    for row in self.report['orders']:
                        if row['signalDate'] == str(day):
                            self.assertEqual(plan[jq(row['code'])]['remaining'], row['quantity'])
                            self.assertEqual(plan[jq(row['code'])]['daily_cap'], row['dailyQuantityCap'])

    def _ipo_padding_frame(self):
        code = '001280.XSHE'
        return pd.DataFrame([
            {'time': pd.Timestamp('2025-12-02'), 'code': code, 'open': np.nan, 'high': np.nan,
             'low': np.nan, 'close': np.nan, 'volume': np.nan, 'money': np.nan, 'paused': np.nan},
            {'time': pd.Timestamp('2025-12-03'), 'code': code, 'open': 10., 'high': 10.,
             'low': 10., 'close': 10., 'volume': 1000., 'money': 10000., 'paused': 0.},
            {'time': pd.Timestamp('2025-12-04'), 'code': code, 'open': 10., 'high': 10.,
             'low': 10., 'close': 10., 'volume': np.nan, 'money': np.nan, 'paused': 1.},
        ])

    def test_r5_exact_paused_error_is_reproduced_and_pre_ipo_rows_are_trimmed_first(self):
        frame = self._ipo_padding_frame()
        day = pd.Timestamp('2025-12-04').date()
        archived = self._load_with_numpy_exports('strategy_joinquant_compat_r5.py')
        with self.assertRaisesRegex(ValueError, '缺少明确的逐日停牌状态'):
            archived._normalise_price(frame, ['001280.XSHE'], day)
        result = strategy._normalise_price(frame, ['001280.XSHE'], day,
                                          listing_dates={'001280.XSHE': pd.Timestamp('2025-12-03')})
        self.assertEqual(list(result['date']), [pd.Timestamp('2025-12-03'), pd.Timestamp('2025-12-04')])
        self.assertEqual(list(result['paused']), [0., 1.])
        self.assertEqual(result.iloc[-1]['volume'], 0.)
        self.assertEqual(result.iloc[-1]['money'], 0.)
        self.assertTrue(pd.isna(frame.iloc[0]['paused']))

    def test_missing_paused_after_ipo_remains_a_detailed_error(self):
        frame = self._ipo_padding_frame()
        frame.loc[2, 'paused'] = np.nan
        with self.assertRaisesRegex(ValueError, 'JQ_PAUSED_INVALID') as error:
            strategy._normalise_price(frame, ['001280.XSHE'], pd.Timestamp('2025-12-04').date(),
                                      listing_dates={'001280.XSHE': pd.Timestamp('2025-12-03')})
        self.assertIn('001280.XSHE@2025-12-04', str(error.exception))
        self.assertIn(strategy.COMPATIBILITY_VERSION, str(error.exception))

    def test_rectangular_pre_ipo_nans_keep_real_member_and_original_top30(self):
        day = pd.Timestamp('2026-11-02').date()
        provider = HistoricalProvider(self.data, day)
        first_ipo = pd.Timestamp(self.data['stocks']['001280']['ipoDate'])
        raw = provider.get_price(['001280.XSHE'], end_date=day, count=300, fq='pre')
        self.assertTrue(raw.loc[raw['time'] < first_ipo, 'paused'].isna().any())
        with provider.patches():
            strategy._capture_session_st(context(day))
            eligible, history, last = strategy.load_signal_inputs(day)
            selected, plan, count = strategy.build_signal(context(day), day)
        self.assertIn('001280.XSHE', eligible)
        self.assertTrue((history.loc[history['code'] == '001280.XSHE', 'date'] >= first_ipo).all())
        self.assertEqual(selected, [jq(code) for code in self.report['signals'][0]['selectedCodes']])

    def test_removing_a_real_post_ipo_day_is_still_rejected(self):
        day = pd.Timestamp('2026-11-02').date()
        provider = HistoricalProvider(self.data, day)

        def incomplete_price(codes, **kwargs):
            frame = provider.get_price(codes, **kwargs)
            return frame.loc[~((frame['code'] == '001280.XSHE')
                               & (frame['time'] == pd.Timestamp('2026-01-06')))].copy()

        with provider.patches(), patch.object(strategy, 'get_price', side_effect=incomplete_price):
            strategy._capture_session_st(context(day))
            with self.assertRaisesRegex(ValueError, '预热不足或历史交易日缺失'):
                strategy.load_signal_inputs(day)

    def test_listing_trim_never_hides_future_rows(self):
        frame = self._ipo_padding_frame()
        with self.assertRaisesRegex(ValueError, '未来日期'):
            strategy._normalise_price(frame, ['001280.XSHE'], pd.Timestamp('2025-12-03').date(),
                                      listing_dates={'001280.XSHE': pd.Timestamp('2025-12-03')})

    def _without_dataframe_to_numpy(self):
        class MissingToNumpy:
            def __get__(self, instance, owner):
                raise AttributeError("'DataFrame' object has no attribute 'to_numpy'")
        return patch.object(pd.DataFrame, 'to_numpy', new=MissingToNumpy())

    def test_r6_to_numpy_error_is_reproduced_and_current_signal_runs_without_method(self):
        day = pd.Timestamp('2026-11-02').date()
        provider = HistoricalProvider(self.data, day)
        archived = self._load_with_numpy_exports('strategy_joinquant_compat_r6.py')
        with self._without_dataframe_to_numpy():
            self.assertFalse(hasattr(pd.DataFrame({'value': [1]}), 'to_numpy'))
            with provider.patches(archived):
                archived._capture_session_st(context(day))
                with self.assertRaisesRegex(AttributeError, 'to_numpy'):
                    archived.load_signal_inputs(day)
            with provider.patches():
                strategy._capture_session_st(context(day))
                selected, plan, count = strategy.build_signal(context(day), day)
        self.assertEqual(selected, [jq(code) for code in self.report['signals'][0]['selectedCodes']])
        for row in self.report['orders']:
            if row['signalDate'] == str(day):
                self.assertEqual(plan[jq(row['code'])]['remaining'], row['quantity'])

    def test_out_of_universe_position_validation_also_works_without_to_numpy(self):
        day = pd.Timestamp('2026-11-02').date()
        provider = HistoricalProvider(self.data, day)
        old_code = '999999.XSHE'
        ctx = context(day, {old_code: types.SimpleNamespace(total_amount=100, closeable_amount=100)})

        def with_old_position(codes, **kwargs):
            if codes == [old_code]:
                return pd.DataFrame([{'time': pd.Timestamp(day), 'code': old_code, 'open': 10.,
                                      'high': 10., 'low': 10., 'close': 10., 'volume': 100000.,
                                      'money': 1000000., 'paused': 0}])
            return provider.get_price(codes, **kwargs)

        with self._without_dataframe_to_numpy(), provider.patches(), patch.object(strategy, 'get_price', side_effect=with_old_position):
            strategy._capture_session_st(ctx)
            selected, plan, count = strategy.build_signal(ctx, day)
        self.assertNotIn(old_code, selected)
        self.assertEqual(plan[old_code]['remaining'], -100)

    def test_current_export_has_no_dataframe_to_numpy_calls(self):
        text = (HERE / 'strategy.py').read_text(encoding='utf-8')
        self.assertNotIn('.to_numpy(', text)

    def test_archived_r7_retries_same_579_share_star_intent_without_required_protection(self):
        archived = self._load_with_numpy_exports('strategy_joinquant_compat_r7.py')
        archived.g.session_index = 1
        archived.g.pending = {'688036.XSHG': {'remaining': 579, 'daily_cap': 10000,
                                             'signal_date': '2026-11-02'}}
        attempts = []

        def reject_unprotected(code, amount, style=None):
            attempts.append((code, amount, style))
            self.assertIsNone(style)
            return None

        star_quote = types.SimpleNamespace(day_open=56.93, high_limit=62.99, low_limit=51.23, paused=False)
        with patch.multiple(archived, create=True, order=reject_unprotected,
                            get_current_data=lambda: {'688036.XSHG': star_quote}):
            for day in ['2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-09']:
                archived.market_open(context(day))
        self.assertEqual(len(attempts), 5)
        self.assertTrue(all(code == '688036.XSHG' and amount == 579 for code, amount, _ in attempts))
        self.assertEqual(archived.g.pending['688036.XSHG']['remaining'], 579)

    def test_star_buy_passes_market_protection_and_preserves_579_share_quantity(self):
        code = '688036.XSHG'
        strategy.g.pending = {code: {'remaining': 579, 'daily_cap': 10000, 'signal_date': '2026-11-02'}}
        star_quote = types.SimpleNamespace(day_open=56.93, high_limit=62.99, low_limit=51.23, paused=False)
        calls = []

        def accepted(code, amount, style=None):
            self.assertIsNotNone(style)
            calls.append((code, amount, style.protection))
            return types.SimpleNamespace(order_id='star-buy', filled=abs(amount))

        with patch.multiple(strategy, create=True, order=accepted,
                            MarketOrderStyle=lambda price: types.SimpleNamespace(protection=price),
                            get_current_data=lambda: {code: star_quote}):
            strategy.market_open(context('2026-11-03'))
        self.assertEqual(calls, [(code, 579, 62.99)])
        self.assertNotIn(code, strategy.g.pending)

    def test_star_sell_passes_lower_market_protection_and_preserves_sellable_quantity(self):
        code = '688036.XSHG'
        strategy.g.pending = {code: {'remaining': -579, 'daily_cap': 10000, 'signal_date': '2026-11-09'}}
        ctx = context('2026-11-10', {code: types.SimpleNamespace(total_amount=579, closeable_amount=579)})
        star_quote = types.SimpleNamespace(day_open=62.38, high_limit=68.62, low_limit=56.14, paused=False)
        calls = []

        def accepted(code, amount, style=None):
            calls.append((code, amount, style.protection))
            return types.SimpleNamespace(order_id='star-sell', filled=abs(amount))

        with patch.multiple(strategy, create=True, order=accepted,
                            MarketOrderStyle=lambda price: types.SimpleNamespace(protection=price),
                            get_current_data=lambda: {code: star_quote}):
            strategy.market_open(ctx)
        self.assertEqual(calls, [(code, -579, 56.14)])
        self.assertNotIn(code, strategy.g.pending)

    def test_missing_position_is_not_queried_or_inserted_by_compatibility_mapping(self):
        class NoMissingLookup(dict):
            def get(self, *args):
                raise AssertionError('不能调用会创建空Position并打印警告的get')

            def __getitem__(self, key):
                if key not in self.keys():
                    raise AssertionError('不能读取不存在的Position')
                return super().__getitem__(key)

        positions = NoMissingLookup()
        ctx = context('2026-11-03', positions)
        self.assertEqual(strategy._position_amount(ctx, '688036.XSHG'), 0)
        self.assertEqual(list(positions), [])
        positions['688036.XSHG'] = types.SimpleNamespace(total_amount=579, closeable_amount=200)
        self.assertEqual(strategy._position_amount(ctx, '688036.XSHG'), 579)
        self.assertEqual(strategy._position_amount(ctx, '688036.XSHG', True), 200)

    def test_invalid_star_protection_cannot_fall_back_to_unprotected_order(self):
        code = '688036.XSHG'
        strategy.g.pending = {code: {'remaining': 579, 'daily_cap': 10000, 'signal_date': '2026-11-02'}}
        star_quote = types.SimpleNamespace(day_open=100., high_limit=10000., low_limit=90., paused=False)
        with patch.multiple(strategy, create=True, order=lambda *args, **kwargs: self.fail('不得发送无效保护价委托'),
                            get_current_data=lambda: {code: star_quote}):
            with self.assertRaisesRegex(ValueError, '科创板市价保护价无效'):
                strategy.market_open(context('2026-11-03'))

    def test_partial_fill_is_reconciled_and_only_remaining_amount_is_retried(self):
        code = '600000.XSHG'
        strategy.g.session_index = 1
        strategy.g.pending = {code: {'remaining': 500, 'daily_cap': 200, 'signal_date': '2026-11-02'}}
        item = types.SimpleNamespace(order_id='1', filled=100)
        amounts = []

        def native_order(security, amount):
            amounts.append(amount)
            return item

        with patch.multiple(strategy, create=True, order=native_order,
                            get_current_data=lambda: {code: quote()}, get_open_orders=lambda: {},
                            get_orders=lambda: {'1': item}, record=lambda **kwargs: None):
            ctx = context('2026-11-03')
            strategy.market_open(ctx)
            self.assertEqual(strategy.g.pending[code]['remaining'], 400)
            item.filled = 150
            strategy.market_close(ctx)
            self.assertEqual(strategy.g.pending[code]['remaining'], 350)
            item.filled = 100
            strategy.market_open(context('2026-11-04'))
        self.assertEqual(amounts, [200, 200])
        self.assertEqual(strategy.g.pending[code]['remaining'], 250)

    def test_sells_precede_buys_and_respect_closeable_amount(self):
        sell, buy = '600000.XSHG', '000001.XSHE'
        strategy.g.pending = {
            buy: {'remaining': 200, 'daily_cap': 200, 'signal_date': '2026-11-02'},
            sell: {'remaining': -300, 'daily_cap': 300, 'signal_date': '2026-11-02'},
        }
        ctx = context('2026-11-03', {sell: types.SimpleNamespace(total_amount=300, closeable_amount=100)})
        calls = []

        def native_order(code, amount):
            calls.append((code, amount))
            return types.SimpleNamespace(order_id=str(len(calls)), filled=abs(amount))

        with patch.multiple(strategy, create=True, order=native_order,
                            get_current_data=lambda: {sell: quote(), buy: quote()}):
            strategy.market_open(ctx)
        self.assertEqual(calls, [(sell, -100), (buy, 200)])

    def test_paused_and_limit_prices_defer_orders(self):
        codes = ['600000.XSHG', '600036.XSHG', '000001.XSHE']
        strategy.g.pending = {code: {'remaining': 100 if i < 2 else -100, 'daily_cap': 100,
                                    'signal_date': '2026-11-02'} for i, code in enumerate(codes)}
        with patch.multiple(strategy, create=True, order=lambda *args: self.fail('不应发单'),
                            get_current_data=lambda: dict(zip(codes, [quote(paused=True), quote(11), quote(9)]))):
            strategy.market_open(context('2026-11-03'))
        self.assertEqual(len(strategy.g.pending), 3)

    def test_market_data_rejects_future_dates_and_missing_codes(self):
        frame = pd.DataFrame([{'time': pd.Timestamp('2026-11-03'), 'code': '600000.XSHG',
                               'open': 10, 'high': 10, 'low': 10, 'close': 10,
                               'volume': 100, 'money': 1000, 'paused': 0}])
        with self.assertRaisesRegex(ValueError, '未来'):
            strategy._normalise_price(frame, ['600000.XSHG'], pd.Timestamp('2026-11-02').date())
        with self.assertRaisesRegex(ValueError, '缺失证券'):
            strategy._normalise_price(frame, ['600000.XSHG', '000001.XSHE'], pd.Timestamp('2026-11-03').date())

    def test_tied_scores_use_security_ascending_and_empty_candidates_are_valid(self):
        row = {'trend_alignment': 0.7, 'volume_price_confirmation': 0.7,
               'crowding_risk': 0.3, 'volume_price_divergence_risk': 0.2,
               'trend_extension_risk': 0.2, 'technical_composite': 0.5, 'kline_event_score': 0}
        factors = pd.DataFrame([dict(row, code='600000.XSHG'), dict(row, code='000001.XSHE')])
        self.assertEqual(list(strategy.rank_candidates(factors)['code']), ['000001.XSHE', '600000.XSHG'])
        factors['volume_price_confirmation'] = 0.1
        self.assertTrue(strategy.rank_candidates(factors).empty)


if __name__ == '__main__':
    unittest.main(verbosity=2)
