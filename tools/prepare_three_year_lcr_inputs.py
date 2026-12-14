"""复用四版LCR原源码，准备真实三年输入；禁止调用研究回测或未来标签。"""
from __future__ import annotations

import argparse
import ast
import importlib.util
import json
import sqlite3
import sys
from datetime import datetime, timezone

import numpy as np
import pandas as pd

from strategy_pool_history import ROOT, DATA, load_market, read, sha256
from prepare_ohlcv_pool_backtests import atomic, fingerprint
from lcr_input_contract import load_original_scores

SCRIPTS = ROOT / 'outputs/sources/joinquant/scripts'
PREFIX = 'csi500_low_crowding_reversal_index_enhancement_'


def historical_kernel():
    """保留原数学表达式，仅剥离联网、未来标签及研究末尾裁剪。"""
    source = SCRIPTS / 'm_quant_csi500_low_crowding_reversal_index_enhancement.py'
    tree = ast.parse(source.read_text(encoding='utf-8-sig'))
    spec = importlib.util.spec_from_file_location('mquant_historical_lcr_kernel', source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    original = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'build_price_base')
    start = next(i for i, node in enumerate(original.body) if isinstance(node, ast.Assign) and ast.unparse(node).startswith('price = price.sort_values'))
    end = next(i for i, node in enumerate(original.body) if isinstance(node, ast.For) and ast.unparse(node.target) == 'horizon')
    pure = ast.FunctionDef(name='historical_price_features', args=ast.arguments(posonlyargs=[], args=[ast.arg(arg='price')], kwonlyargs=[], kw_defaults=[], defaults=[]),
                           body=original.body[start:end] + [ast.Return(value=ast.Name(id='price', ctx=ast.Load()))], decorator_list=[])
    factors = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'build_factor_table')

    class RemoveLabels(ast.NodeTransformer):
        def visit_ListComp(self, node):
            if 'future_return_' in ast.unparse(node):
                return ast.copy_location(ast.List(elts=[], ctx=ast.Load()), node)
            return self.generic_visit(node)

    factors = RemoveLabels().visit(factors)
    adapted = ast.fix_missing_locations(ast.Module(body=[pure, factors], type_ignores=[]))
    if 'future_return_' in ast.unparse(adapted):
        raise ValueError('未来标签剥离失败')
    exec(compile(adapted, str(source), 'exec'), module.__dict__)
    return module


def history_frame(core):
    rows = []
    for code, stock in core['stocks'].items():
        adjustments = sorted(stock['adjustments'], key=lambda row: row['dividOperateDate'])
        for raw in stock['bars']:
            factor = 1.
            for event in adjustments:
                if event['dividOperateDate'] > raw['date']:
                    break
                factor = float(event['backAdjustFactor'])
            row = {key: raw[key] for key in ['date', 'open', 'high', 'low', 'close', 'preclose', 'volume', 'amount']}
            row.update(code=code, raw_close=raw['close'], security=stock['security'], name=stock['name'])
            for key in ['open', 'high', 'low', 'close', 'preclose']:
                row[key] = float(row[key]) * factor if row[key] is not None else np.nan
            rows.append(row)
    history = pd.DataFrame(rows).sort_values(['code', 'date']).reset_index(drop=True)
    history['change_pct'] = history.groupby('code')['close'].pct_change(fill_method=None) * 100
    return history


def original_factor_table(core, history):
    kernel = historical_kernel()
    price = history.rename(columns={'amount': 'money'}).copy()
    price['date'] = pd.to_datetime(price['date'])
    price = kernel.historical_price_features(price)
    members = {pd.Timestamp(day): {row['code'].split('.')[-1] for row in entry['members']}
               for day, entry in core['memberships'].items() if '2023-01-01' <= day <= '2025-12-31'}
    with sqlite3.connect((DATA / 'valuations/data.sqlite').as_uri() + '?mode=ro', uri=True) as connection:
        valuations = pd.read_sql_query('SELECT date,code,market_cap,turnover_ratio FROM valuations', connection)
    valuations['date'] = pd.to_datetime(valuations['date'])
    kernel.build_price_base = lambda: (price, members, list(members), list(core['stocks']))
    kernel.fetch_fundamentals_for_days = lambda universe: valuations
    benchmark = pd.DataFrame(core['benchmark'])
    benchmark['time'] = pd.to_datetime(benchmark['date'])
    # 原市场状态函数接收真实指数输入，仍使用原20/252日窗口和shift(1)。
    kernel.get_price = lambda *args, **kwargs: benchmark.copy()
    kernel.SLICE_START, kernel.SLICE_END = '2023-01-01', '2025-12-31'
    table, _ = kernel.build_factor_table()
    table['date'] = table['date'].dt.strftime('%Y-%m-%d')
    sys.path.insert(0, str(SCRIPTS))
    import optimize_csi500_lcr_candidates as optimizer
    return optimizer.add_engineered_factors(table), optimizer


def main(versions=('v0', 'v1', 'v2', 'v2_1')):
    valuation = read(DATA / 'valuations/manifest.json')
    if valuation['status'] != 'ready' or sha256(DATA / 'valuations/data.sqlite') != valuation['sha256']:
        raise ValueError('股本估值来源未通过检查')
    fixed_path = ROOT / 'outputs/sources/joinquant/symbols/csi500_lcr_v1_latest_symbols_20260723-001813.csv'
    fixed = pd.read_csv(fixed_path, dtype=str)['code'].str.split('.').str[0].str.zfill(6).tolist()
    core = load_market('000905', extra_codes=fixed if 'v2' in versions else ())
    print(json.dumps({'phase': 'market_loaded', 'stocks': len(core['stocks'])}), flush=True)
    history = history_frame(core)
    dates = [day for day in core['calendar'] if '2023-01-01' <= day <= '2025-12-31']
    members = {day: sorted(row['code'].split('.')[-1] for row in core['memberships'][day]['members']) for day in dates}
    bars = {code: {row['date']: row for row in stock['bars']} for code, stock in core['stocks'].items()}
    table = optimizer = None
    if any(version in versions for version in ('v0', 'v1')):
        table, optimizer = original_factor_table(core, history)
        print(json.dumps({'phase': 'original_factors_built', 'rows': len(table), 'dates': table['date'].nunique()}), flush=True)
    base = max(day for day in core['calendar'] if day < dates[0])
    execution_stocks = {code: {**stock, 'bars': [{**bar, 'code': code} for bar in stock['bars'] if bar['date'] >= base]}
                        for code, stock in core['stocks'].items()}
    source_paths = [SCRIPTS / 'm_quant_csi500_low_crowding_reversal_index_enhancement.py',
                    SCRIPTS / 'optimize_csi500_lcr_candidates.py', ROOT / 'outputs/position-stress/scripts/position_stress_lab.py',
                    DATA / 'memberships/000905.json', DATA / 'benchmarks/000905.XSHG.json', DATA / 'valuations/manifest.json',
                    ROOT / 'tools/strategy_pool_history.py', ROOT / 'tools/lcr_input_contract.py', __file__]
    sources = [fingerprint(__import__('pathlib').Path(path)) for path in source_paths] + [core['sourceDatabase']]
    emitted = []
    for version in versions:
        dynamic = version in ('v2', 'v2_1')
        field = 'mean_reversion_score' if version == 'v2' else 'low_crowding_reversal_score'
        if dynamic:
            # 先绑定当日股票池，再调用原截面评分，避免池外股票改变排名。
            keys = pd.DataFrame([{'date': day, 'code': code} for day in dates for code in (fixed if version == 'v2' else members[day])
                                 if day >= core['stocks'][code]['ipoDate'] and (not core['stocks'][code]['outDate'] or day < core['stocks'][code]['outDate'])])
            scores = load_original_scores()(keys, history)
            scores['money'], scores['money_ma_20'] = scores['amount'], scores['amount_ma20']
            scores['close'] = scores['raw_close']
            fields = [field, 'money', 'money_ma_20', 'close']
        else:
            scores = table.copy()
            scores['close'] = [float(bars[code][day]['close']) for code, day in zip(scores['code'], scores['date'])]
            fields = (list(optimizer.CANDIDATE_VARIANTS[0].weights) if version == 'v0' else
                      ['jq_lcr_volume_liquidity_balance', 'jq_lcr_volume_stability', 'jq_lcr_volume_stability_cap_neutral', 'jq_lcr_volume_stability_residual']) + ['money', 'money_ma_20', 'close']
        snapshots = {}
        for day, part in scores.groupby('date', sort=True):
            rows, excluded = [], []
            membership = fixed if version == 'v2' else members[day]
            by_code = part.set_index('code').to_dict(orient='index')
            for code in membership:
                stock, bar, row = core['stocks'][code], bars[code].get(day), by_code.get(code)
                reason = None
                if day < stock['ipoDate']:
                    reason = 'not_yet_listed'
                elif stock['outDate'] and day >= stock['outDate']:
                    reason = 'historical_delisted'
                elif not bar:
                    raise ValueError(f'{day} {code} 缺少当日应有行情')
                elif bar['isST'] == '1' or bar['listedSessions'] < 60:
                    reason = 'historical_ST' if bar['isST'] == '1' else 'listed_less_than_60_sessions'
                elif bar['tradestatus'] != '1' or bar['volume'] <= 0 or bar['amount'] <= 0:
                    reason = 'historical_nontrading'
                elif row is None or any(not np.isfinite(row.get(key, np.nan)) for key in fields):
                    raise ValueError(f'{day} {code} 缺少原公式输入，拒绝发布')
                if reason:
                    excluded.append({'code': code, 'reason': reason})
                else:
                    rows.append({'code': code, 'dataAsOf': day + 'T15:00:00+08:00', 'availableAt': day + 'T18:30:00+08:00',
                                 'values': {key: float(row[key]) for key in fields},
                                 'marketCapBucket': row.get('market_cap_bucket', 'not_used'), 'marketRegime': row.get('market_regime', 'not_used')})
            snapshots[day] = {'asOf': day + 'T18:30:00+08:00', 'sourceVersion': sources[2 if dynamic else 0]['sha256'],
                              'membershipSource': 'fixed 2026-07-23 research list; hindsight selected' if version == 'v2' else 'CSI official adjustment announcements; daily historical reconstruction',
                              'membershipAvailableAt': ('2026-07-23' if version == 'v2' else max(core['memberships'][day]['versionDates'])) + 'T18:30:00+08:00',
                              'members': sorted(membership), 'rows': rows, 'excluded': excluded}
        if sorted(snapshots) != dates:
            raise ValueError('三年逐日因子日期不完整')
        snapshot = {'schema': 'pool-backtest-snapshot.v1', 'strategyId': PREFIX + version, 'variant': 'pool_original_rules_account_v1',
                    'universe': {'id': 'fixed_research' if version == 'v2' else 'csi500',
                                 'membership': 'fixed_research_hindsight' if version == 'v2' else 'last_observed_historical_slice' if version == 'v2_1' else 'point_in_time'},
                    'period': {'start': '2023-01-01', 'end': '2025-12-31'}, 'calendar': [base, *dates], 'stocks': execution_stocks,
                    'benchmark': {'id': '000905.XSHG', 'source': 'Tencent verified index daily', 'rows': [row for row in core['benchmark'] if base <= row['date'] <= dates[-1]]},
                    'factorSnapshots': snapshots, 'sourceFiles': sources + ([fingerprint(fixed_path)] if version == 'v2' else []),
                    'sourceScriptSha256': sources[2 if dynamic else 0]['sha256'], 'factorWarmupStart': core['calendar'][0],
                    'sourcePolicy': '复用原评分函数及原因子表达式；真实年度行情、历史状态、公司行动和官方逐日历史成员，腾讯指数，东方财富股本推导估值。保留原供应商口径差异，不宣称聚宽原值复现。无未来收益标签或末尾20日研究裁剪；收盘后重建信号，次日开盘执行。v2保持2026固定池的事后选样偏差；v2.1协议沿用旧membership名称，实际每天均有官方历史成员。未执行账户回测。',
                    'createdAt': datetime.now(timezone.utc).isoformat()}
        directory = ROOT / 'outputs/pool-backtest/inputs' / snapshot['strategyId']
        directory.mkdir(parents=True, exist_ok=True)
        temporary = directory / 'three-year-input.tmp'
        with temporary.open('w', encoding='utf-8') as stream:
            json.dump(snapshot, stream, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
        identifier = sha256(temporary)
        temporary.replace(directory / (identifier + '.json'))
        manifest = {'strategyId': snapshot['strategyId'], 'snapshotId': identifier, 'period': snapshot['period'], 'stocks': len(execution_stocks),
                    'factorDates': len(snapshots), 'createdAt': snapshot['createdAt']}
        atomic(directory / 'latest.json', manifest)
        emitted.append(manifest)
        print(json.dumps({'phase': 'input_written', **manifest}), flush=True)
    atomic(DATA / 'lcr-inputs-manifest.json', {'inputs': emitted, 'backtestExecuted': False, 'requiresRuntimeInputValidation': True})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--strategies', nargs='+', choices=['v0', 'v1', 'v2', 'v2_1'], default=['v0', 'v1', 'v2', 'v2_1'])
    main(parser.parse_args().strategies)
