"""合成输入仅用于组件正确性测试，不是全A历史业绩。"""
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

import numpy as np
import pandas as pd

from annual_benchmark import normalize, verify
from annual_components import freeze, component_lock, run
from annual_factor_runner import known_at, run_factors, validate_bar
from core_backtest_factors import FACTOR_NAMES, original_formula
from prepare_long_backtest import ROOT, REQUIRED, atomic, build_bundle, digest


def fixture(root, count=80):
    bundle = root/'bundle'
    bundle.mkdir()
    warmup = [d.strftime('%Y-%m-%d') for d in pd.bdate_range(end='2022-12-30', periods=130)]
    sessions = ['2023-01-03', '2024-01-02', '2025-01-02']
    dates = warmup+sessions
    codes = [str(600000+i) for i in range(count)]
    meta = {'schema': 'mquant-long-snapshot.v1', 'universe': {'id': 'all_a', 'membership': 'point_in_time'},
            'minListedTradingDays': 126, 'evidence': {k: {'verified': True, 'source': 'synthetic-test-only'} for k in REQUIRED},
            'calendarYears': {str(y): {'verified': True, 'source': 'synthetic-test-only', 'sessions': 1} for y in (2023, 2024, 2025)}}
    atomic(bundle/'meta.json', meta)
    rows = {'calendar': [{'date': d} for d in dates], 'securities': [{'code': c, 'name': '合成测试', 'exchange': 'sh',
            'ipo_date': '2000-01-01', 'out_date': None, 'source': 'synthetic-test-only'} for c in codes],
            'actions': [], 'memberships': [{'date': d, 'code': c, 'available_at': d+'T15:00:00+08:00', 'source': 'synthetic-test-only'} for d in sessions for c in codes],
            'benchmark': [{'date': d, 'close': 100} for d in dates], 'bars': []}
    original_prices = []
    for i, code in enumerate(codes):
        for index, day in enumerate(dates):
            close = 10+i*.03+index*.002+np.sin(index*.12+i)*.1
            volume = 100000+index*100+i*200
            bar = {'date': day, 'code': code, 'open': close-.01, 'high': close+.1, 'low': close-.1,
                   'close': close, 'preclose': close-.002, 'volume': volume, 'amount': volume*close,
                   'adjustflag': '3', 'tradestatus': '1', 'isST': '0', 'listedSessions': 1000+index}
            rows['bars'].append({'date': day, 'code': code, 'payload': bar})
            original_prices.append({'date': pd.Timestamp(day), 'code': code, 'open': bar['open'], 'high': bar['high'],
                                    'low': bar['low'], 'close': close, 'volume': volume, 'money': bar['amount']})
    for name, values in rows.items():
        (bundle/(name+'.jsonl')).write_text(''.join(json.dumps(r)+'\n' for r in values), encoding='utf-8')
    return bundle, codes, dates, sessions, pd.DataFrame(original_prices)


class BenchmarkTests(unittest.TestCase):
    def setUp(self):
        self.days = ['2022-12-30', '2023-01-03', '2024-01-02', '2025-01-02']
        self.rows = [{'date': d, 'close': 3800+i} for i, d in enumerate(self.days)]

    def test_full_dual_source_price_series_and_base_day(self):
        report = verify(self.rows, self.rows, self.days)
        self.assertEqual(report['status'], 'passed')
        self.assertEqual(report['baseDate'], '2022-12-30')
        self.assertEqual(report['expectedRows'], 4)

    def test_missing_base_or_interior_date_blocks_without_interpolation(self):
        for missing in range(4):
            report = verify(self.rows[:missing]+self.rows[missing+1:], self.rows, self.days)
            self.assertEqual(report['status'], 'blocked')
            self.assertEqual(report['missingPrimary'], [self.days[missing]])
            self.assertEqual(report['imputedRows'], 0)

    def test_disagreement_and_nontrading_dates_block(self):
        different = [*self.rows[:-1], {**self.rows[-1], 'close': 9999}]
        self.assertEqual(verify(self.rows, different, self.days)['mismatchCount'], 1)
        self.assertEqual(verify(self.rows+[{'date': '2023-01-07', 'close': 3800}], self.rows, self.days)['status'], 'blocked')

    def test_duplicates_nonfinite_or_invalid_dates_are_rejected(self):
        for rows in ([self.rows[0], self.rows[0]], [{'date': '2023-02-30', 'close': 10}], [{'date': '2023-01-03', 'close': float('nan')}]):
            with self.assertRaises(ValueError):
                normalize(rows, '2022-01-01', '2025-12-31')


class FactorTests(unittest.TestCase):
    def test_disk_streamed_full_cross_section_matches_original_seven_factors(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            bundle, codes, dates, sessions, price = fixture(root)
            source = ROOT/'outputs/core-backtest/preparation/formula/original-script.py'
            report = run_factors(bundle, root/'pipeline', source, codes, expected_calendar=dates)
            self.assertEqual(report['status'], 'passed')
            self.assertEqual(report['rows'], 240)
            original, _ = original_formula(root/'reference', source.read_text(encoding='utf-8-sig'))
            expected = original(price, {pd.Timestamp(d): set(codes) for d in sessions}).set_index(['date', 'code'])
            records = [json.loads(line) for line in (bundle/'factors.jsonl').read_text(encoding='utf-8').splitlines()]
            self.assertEqual(len(records), 240)
            for row in records:
                for key in FACTOR_NAMES:
                    self.assertAlmostEqual(row['payload'][key], expected.loc[(pd.Timestamp(row['date']), row['code']), key], places=8)
            self.assertEqual(report['factorsSha256'], digest(bundle/'factors.jsonl'))
            self.assertFalse(report['canRunBacktest'])

    def test_refuses_reduced_universe_and_shortened_calendar(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            bundle, codes, dates, _, _ = fixture(root, 1)
            source = ROOT/'outputs/core-backtest/preparation/formula/original-script.py'
            with self.assertRaisesRegex(ValueError, '禁止缩池'):
                run_factors(bundle, root/'p', source, [*codes, '600999'])
            with self.assertRaisesRegex(ValueError, '禁止缩短区间'):
                run_factors(bundle, root/'p', source, codes, expected_calendar=[*dates, '2025-01-03'])
            self.assertFalse((bundle/'factors.jsonl').exists())

    def test_original_zero_volume_nan_is_preserved_with_evidence_and_full_coverage(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            bundle, codes, dates, sessions, price = fixture(root)
            path = bundle/'bars.jsonl'
            rows = [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines()]
            for row in rows:
                if row['code'] == codes[0]:
                    row['payload'].update(volume=0, amount=0, tradestatus='0')
            path.write_text(''.join(json.dumps(row)+'\n' for row in rows), encoding='utf-8')
            source = ROOT/'outputs/core-backtest/preparation/formula/original-script.py'
            report = run_factors(bundle, root/'pipeline', source, codes, expected_calendar=dates)
            self.assertEqual(report['rows'], 240)
            self.assertEqual(report['originalUndefinedRows'], 3)
            actual = [json.loads(line) for line in (bundle/'factors.jsonl').read_text(encoding='utf-8').splitlines()]
            price.loc[price['code'] == codes[0], ['volume', 'money']] = 0
            original, _ = original_formula(root/'reference', source.read_text(encoding='utf-8-sig'))
            expected = original(price, {pd.Timestamp(d): set(codes) for d in sessions}).set_index(['date', 'code'])
            for row in actual:
                payload = row['payload']
                values = payload['values'] if row['code'] == codes[0] else payload
                for key in FACTOR_NAMES:
                    reference = expected.loc[(pd.Timestamp(row['date']), row['code']), key]
                    if pd.isna(reference):
                        self.assertIsNone(values[key])
                    else:
                        self.assertAlmostEqual(values[key], reference, places=8)
                if row['code'] == codes[0]:
                    self.assertEqual(payload['availability']['reason'], 'zero_volume_20_sessions')
                    self.assertEqual(payload['availability']['windowEnd'], row['date'])

    def test_interrupted_indicator_run_resumes_committed_securities(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            bundle, codes, dates, _, _ = fixture(root)
            source = ROOT/'outputs/core-backtest/preparation/formula/original-script.py'
            def interrupt(value):
                if value['phase'] == 'factor_indicators':
                    raise ValueError('模拟进程中断')
            with self.assertRaisesRegex(ValueError, '模拟进程中断'):
                run_factors(bundle, root/'pipeline', source, codes, progress=interrupt, expected_calendar=dates)
            self.assertFalse((bundle/'factors.jsonl').exists())
            events = []
            report = run_factors(bundle, root/'pipeline', source, codes, progress=events.append, expected_calendar=dates)
            self.assertEqual(report['rows'], 240)
            self.assertEqual([p['processed'] for p in events if p['phase'] == 'factor_indicators'], [80])

    def test_unknown_status_invalid_prices_and_future_interpolation_rejected(self):
        bar = {'code': '600000', 'date': '2023-01-03', 'adjustflag': '3', 'isST': '0', 'tradestatus': '1',
               'open': 10, 'high': 11, 'low': 9, 'close': 10, 'preclose': 10, 'volume': 100, 'amount': 1000}
        for change in ({'isST': None}, {'tradestatus': None}, {'usesFutureData': True}, {'imputed': True},
                       {'low': 12}, {'close': float('inf')}, {'availableAt': '2023-01-04T10:00:00+08:00'}):
            with self.assertRaises(ValueError):
                validate_bar({**bar, **change}, '600000', {'2023-01-03'})

    def test_visible_time_is_compared_as_timestamp_with_timezone(self):
        self.assertTrue(known_at('2023-01-03T10:00:00Z', '2023-01-03'))
        self.assertFalse(known_at('2023-01-03T11:00:00Z', '2023-01-03'))
        self.assertFalse(known_at('2023-01-03T10:00:00', '2023-01-03'))

    def test_adjustment_on_an_uncovered_session_is_not_silently_omitted(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)
            bundle,codes,dates,_,_=fixture(root,1)
            row={'code':codes[0],'payload':{'kind':'adjustment','row':{
                'dividOperateDate':'2023-01-04','backAdjustFactor':'1.01'}}}
            (bundle/'actions.jsonl').write_text(json.dumps(row)+'\n',encoding='utf-8')
            with self.assertRaisesRegex(ValueError,'事件日期不在交易日历'):
                run_factors(bundle,root/'pipeline',ROOT/'outputs/core-backtest/preparation/formula/original-script.py',codes,expected_calendar=dates)
            self.assertFalse((bundle/'factors.jsonl').exists())

    def test_unused_warmup_fields_can_be_unknown_but_execution_remains_strict(self):
        bar={'code':'600000','date':'2022-01-04','adjustflag':'3','isST':None,'tradestatus':'1',
             'open':10,'high':11,'low':9,'close':10,'preclose':None,'volume':100,'amount':1000}
        actual=validate_bar(bar,'600000',{'2022-01-04'},require_execution_fields=False)
        self.assertIsNone(actual['isST'])
        self.assertIsNone(actual['preclose'])
        with self.assertRaises(ValueError):
            validate_bar(bar,'600000',{'2022-01-04'})
        for change in ({'tradestatus':None},{'usesFutureData':True},{'low':12}):
            with self.assertRaises(ValueError):
                validate_bar({**bar,**change},'600000',{'2022-01-04'},require_execution_fields=False)


class SnapshotTests(unittest.TestCase):
    def test_concurrent_component_tasks_cannot_overwrite_each_other(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            with component_lock(root/'outputs/long-backtest/pipeline'):
                with self.assertRaisesRegex(ValueError, '任务运行中'):
                    run(root, 'check')

    def test_input_hashes_are_bound_and_existing_snapshot_is_not_rewritten(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            bundle, _, _, _, _ = fixture(root, 1)
            (bundle/'factors.jsonl').write_text('', encoding='utf-8')
            output = root/'out'
            result = build_bundle(bundle, output)
            self.assertEqual(result['inputSha256']['bars.jsonl'], digest(bundle/'bars.jsonl'))
            self.assertEqual(result, build_bundle(bundle, output))
            file = output/'snapshots'/result['snapshotId']/'data.sqlite'
            with file.open('ab') as stream:
                stream.write(b'tamper')
            with self.assertRaisesRegex(ValueError, '篡改'):
                build_bundle(bundle, output)

    def test_formula_sample_validation_alone_cannot_freeze(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            with self.assertRaisesRegex(ValueError, '实际因子重算'):
                freeze(root/'bundle', root/'out', root/'pipeline')


if __name__ == '__main__':
    unittest.main()
