"""准备市场状态组合的三年组件输入；用因果分层修复原全样本qcut未来泄漏。"""
from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone

import numpy as np
import pandas as pd

from strategy_pool_history import ROOT, DATA, read, sha256, load_market, symbol_aliases
from prepare_ohlcv_pool_backtests import atomic, fingerprint
from prepare_three_year_lcr_inputs import history_frame

ID = 'akshare_regime_switch_contraction_mean_reversion_v1'
VARIANT = 'regime_csi300_expanding_qcut_no_future_v1'


def causal_regimes(market_returns):
    volatility = market_returns.rolling(20, min_periods=20).std()
    states = []
    observed = []
    for value in volatility:
        if not np.isfinite(value):
            states.append('warmup')
            continue
        observed.append(value)
        if len(observed) < 60:
            states.append('warmup')
            continue
        # 原qcut(rank(method='first'),3)的同分顺序和插值边界，范围只到当前日。
        rank = sum(prior <= value for prior in observed[:-1]) + 1
        states.append('low_volatility' if rank <= 1 + (len(observed) - 1) / 3 else
                      'medium_volatility' if rank <= 1 + 2 * (len(observed) - 1) / 3 else 'high_volatility')
    return pd.DataFrame({'marketReturn': market_returns, 'volatility20': volatility, 'regime': states}, index=market_returns.index)


def main():
    warmup = read(DATA / 'memberships-warmup/000300.json')
    aliases = symbol_aliases()
    canonical = lambda code: aliases.get(code, code)
    core = load_market('000300', extra_codes={code for members in warmup['memberships'].values() for code in members})
    history = history_frame(core)
    history['return1'] = history.groupby('code')['close'].pct_change(fill_method=None)
    history['amountMean20'] = history.groupby('code')['amount'].transform(lambda series: series.rolling(20, min_periods=20).mean())
    returns = history.pivot(index='date', columns='code', values='return1')
    amounts = history.pivot(index='date', columns='code', values='amountMean20')
    market = {}
    for day, members in warmup['memberships'].items():
        codes = [canonical(code) for code in members]
        series = returns.loc[day, codes]
        if series.isna().any():
            raise ValueError(day + '真实历史成分收益缺失，拒绝缩小市场状态截面')
        market[day] = float(series.mean())
    states = causal_regimes(pd.Series(market).sort_index())
    routes = read(ROOT / 'outputs/sources/akshare/results/akshare_paper_watch_execution_pack_20260709.json')
    definitions = read(ROOT / 'platform/quant-factor-platform/backtest/ohlcv-strategies.json')
    specs = {row['id']: row for row in definitions['strategies']}
    enabled = sorted([route for route in routes['routes'] if route['can_enter_paper_watch']], key=lambda row: row['paper_watch_priority'])
    if len(enabled) != 2:
        raise ValueError('原市场状态组合组件数量变化，须核对执行口径')
    snapshots, inputs, sources = {}, {}, []
    for route in enabled:
        directory = ROOT / 'outputs/pool-backtest/inputs' / route['strategy_id']
        manifest = read(directory / 'latest.json')
        path = directory / (manifest['snapshotId'] + '.json')
        if sha256(path) != manifest['snapshotId']:
            raise ValueError('原组件输入指纹不符')
        inputs[route['strategy_id']] = read(path)
        sources.append(fingerprint(path))
    primary = inputs[enabled[0]['strategy_id']]
    if len(primary['factorSnapshots']) != 727:
        raise ValueError('组件输入尚未覆盖三年')
    for day, first in primary['factorSnapshots'].items():
        state = states.loc[day]
        if state['regime'] == 'warmup':
            raise ValueError(day + '市场状态预热不足')
        membership = first['members']
        liquidity = amounts.loc[day, membership]
        if liquidity.isna().any():
            raise ValueError(day + '历史成分20日成交额不完整')
        ranked = liquidity.rank(pct=True, method='average')
        bucket = {code: 'low_liquidity' if value <= 1 / 3 else 'mid_liquidity' if value <= 2 / 3 else 'high_liquidity' for code, value in ranked.items()}
        route = next((row for row in enabled if row['allowed_market_regime'] == state['regime']), None)
        rows, excluded = [], []
        if route:
            component = inputs[route['strategy_id']]['factorSnapshots'][day]
            if component['members'] != membership:
                raise ValueError('两个组件历史成员冲突')
            spec = specs[route['strategy_id']]
            for row in component['rows']:
                if bucket[row['code']] != route['allowed_liquidity_bucket']:
                    excluded.append({'code': row['code'], 'reason': 'outside_original_liquidity_layer'})
                    continue
                score = sum(weight * row['values'][factor] for factor, weight in spec['factors'].items()) + spec['scoreOffset']
                rows.append({'code': row['code'], 'dataAsOf': row['dataAsOf'], 'availableAt': row['availableAt'],
                             'values': {'regime_component_score': float(score), 'close': row['values']['close'], 'money': row['values']['money']},
                             'componentId': route['strategy_id'], 'marketRegime': state['regime'], 'liquidityBucket': bucket[row['code']]})
            excluded.extend(component['excluded'])
            if len(rows) < 15:
                excluded.extend({'code': row['code'], 'reason': 'original_candidate_count_below_15'} for row in rows)
                rows = []
        else:
            excluded = [{'code': code, 'reason': 'outside_original_market_regime_routes'} for code in membership]
        snapshots[day] = {'asOf': first['asOf'], 'sourceVersion': sha256(__import__('pathlib').Path(__file__)),
                          'membershipSource': first['membershipSource'], 'membershipAvailableAt': first['membershipAvailableAt'],
                          'members': membership, 'rows': rows, 'excluded': excluded,
                          'marketState': {'regime': state['regime'], 'volatility20': float(state['volatility20']), 'marketReturn': float(state['marketReturn']),
                                          'knownThroughDate': day, 'componentId': route['strategy_id'] if route else None}}
    sources.extend([fingerprint(DATA / 'memberships-warmup/000300.json'),
                    fingerprint(ROOT / 'outputs/sources/akshare/scripts/build_akshare_regime_switch_strategy.py'),
                    fingerprint(ROOT / 'outputs/sources/akshare/scripts/build_ohlcv_factor_backtest.py'),
                    fingerprint(ROOT / 'outputs/sources/akshare/results/akshare_paper_watch_execution_pack_20260709.json'), fingerprint(__import__('pathlib').Path(__file__))])
    formula = hashlib.sha256(json.dumps(sources, sort_keys=True).encode()).hexdigest()
    snapshot = {**{key: value for key, value in primary.items() if key not in ['factorSnapshots', 'strategyId', 'variant', 'sourceFiles', 'sourcePolicy', 'sourceScriptSha256', 'createdAt']},
                'strategyId': ID, 'variant': VARIANT, 'factorSnapshots': snapshots, 'sourceFiles': sources, 'sourceScriptSha256': formula,
                'sourcePolicy': '原两组件权重与低波动收缩突破/高波动均值回归、中流动性层、Top20规则；官方逐日沪深300历史成分。明确修复原全样本qcut未来泄漏：使用截至当日的历史波动样本扩展分位，20日波动，最少60个有效历史波动日。该版本不等同原事后研究收益。中波动或候选不足15只时不新开仓；收盘信号次日开盘模拟。未执行账户回测。',
                'createdAt': datetime.now(timezone.utc).isoformat()}
    directory = ROOT / 'outputs/pool-backtest/inputs' / ID
    directory.mkdir(parents=True, exist_ok=True)
    temporary = directory / 'three-year-input.tmp'
    with temporary.open('w', encoding='utf-8') as stream:
        json.dump(snapshot, stream, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
    identifier = sha256(temporary)
    temporary.replace(directory / (identifier + '.json'))
    manifest = {'strategyId': ID, 'snapshotId': identifier, 'period': snapshot['period'], 'stocks': len(snapshot['stocks']),
                'factorDates': len(snapshots), 'createdAt': snapshot['createdAt'], 'variant': VARIANT}
    atomic(directory / 'latest.json', manifest)
    atomic(DATA / 'regime-input-manifest.json', {**manifest, 'stateDays': len(states), 'futureLeakFixed': True,
           'changesResearchFormulaScope': True, 'backtestExecuted': False, 'requiresRuntimeInputValidation': True})
    print(json.dumps(manifest), flush=True)


if __name__ == '__main__':
    main()
