"""六个日线组合的因子输入：仅计算截至决策日的特征，不读取未来收益。"""
from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
REGISTRY = ROOT / 'platform/quant-factor-platform/backtest/ohlcv-strategies.json'
BASE_FACTORS = [
    'ak_volume_price_confirmation', 'ak_trend_quality', 'ak_low_volatility_quality',
    'ak_kline_confirmation', 'ak_crowding_risk', 'ak_volatility_contraction_quality',
    'ak_breakout_confirmation', 'ak_pullback_support_quality', 'ak_liquidity_stability',
]


def fingerprint(path):
    return {'file': path.relative_to(ROOT).as_posix(), 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()}


def safe_div(left, right):
    return left / right.replace(0, np.nan)


def raw_features(frame):
    """保持原研究脚本的滚动窗口与原始公式；截面排名在历史成员筛选后进行。"""
    frames = []
    for _, group in frame.groupby('code', sort=False):
        g = group.sort_values('date').copy()
        g['ret_1'] = g['close'].pct_change(fill_method=None)
        g['ret_5'] = g['close'].pct_change(5, fill_method=None)
        g['ret_20'] = g['close'].pct_change(20, fill_method=None)
        g['ma20'] = g['close'].rolling(20, min_periods=20).mean()
        g['ma60'] = g['close'].rolling(60, min_periods=60).mean()
        g['vol20'] = g['ret_1'].rolling(20, min_periods=20).std()
        g['vol60'] = g['ret_1'].rolling(60, min_periods=60).std()
        g['volume_ma20'] = g['volume'].rolling(20, min_periods=20).mean()
        g['volume_std20'] = g['volume'].rolling(20, min_periods=20).std()
        g['amount_ma20'] = g['amount'].rolling(20, min_periods=20).mean()
        g['amount_std20'] = g['amount'].rolling(20, min_periods=20).std()
        g['prior_high20'] = g['close'].rolling(20, min_periods=20).max().shift(1)
        g['drawdown60'] = safe_div(g['close'], g['close'].rolling(60, min_periods=60).max()) - 1
        frames.append(g)
    out = pd.concat(frames, ignore_index=True)
    day_range = (out['high'] - out['low']).replace(0, np.nan)
    close_position = (out['close'] - out['low']) / day_range
    upper_shadow = (out['high'] - out[['open', 'close']].max(axis=1)) / day_range
    lower_shadow = (out[['open', 'close']].min(axis=1) - out['low']) / day_range
    body_return = out['close'] / out['open'] - 1
    volume_ratio = safe_div(out['volume'], out['volume_ma20'])
    amount_ratio = safe_div(out['amount'], out['amount_ma20'])
    activity_ratio = amount_ratio.where(amount_ratio.notna(), volume_ratio)
    activity_stability = (1 / (1 + safe_div(out['amount_std20'], out['amount_ma20']))).where(
        out['amount_std20'].notna() & out['amount_ma20'].notna(),
        1 / (1 + safe_div(out['volume_std20'], out['volume_ma20'])),
    )
    ma_gap = safe_div(out['ma20'], out['ma60']) - 1
    close_gap = safe_div(out['close'], out['ma20']) - 1
    prior_gap = safe_div(out['close'], out['prior_high20']) - 1
    out['raw_volume_price'] = .35 * out['ret_20'] + .25 * np.log(volume_ratio.clip(.2, 5)) + .20 * np.log(activity_ratio.clip(.2, 5)) + .20 * close_position
    out['raw_trend_quality'] = .45 * out['ret_20'] + .35 * ma_gap + .20 * close_gap.clip(-.20, .20)
    out['raw_low_volatility_quality'] = -.65 * out['vol20'] + .35 * out['drawdown60']
    # 原公式明确将零振幅的影线比率解释为0；收盘位置仍保留缺失并显式剔除。
    out['raw_kline_confirmation'] = .45 * body_return.clip(-.08, .08) + .35 * close_position - .20 * upper_shadow.fillna(0)
    # 换手率缺失不沿用原脚本的补0，交由截面覆盖检查显式记录排除。
    out['raw_crowding_risk'] = .30 * np.log(volume_ratio.clip(.2, 8)) + .25 * out['turnover'] / 100 + .25 * out['ret_5'].clip(-.2, .5) + .20 * close_gap.clip(-.2, .5)
    out['raw_volatility_contraction_quality'] = -.42 * out['vol20'] - .28 * out['vol60'] + .18 * activity_stability + .12 * (-out['drawdown60'].abs())
    out['raw_breakout_confirmation'] = .30 * prior_gap.clip(-.10, .12) + .24 * np.log(activity_ratio.clip(.2, 5)) + .22 * close_position + .14 * body_return.clip(-.08, .08) + .10 * activity_stability
    out['raw_pullback_support_quality'] = .28 * ma_gap.clip(-.10, .15) + .24 * (-close_gap.abs().clip(upper=.20)) + .18 * lower_shadow.fillna(0) + .16 * (-out['ret_5'].clip(-.20, .20).abs()) + .14 * close_position
    out['raw_liquidity_stability'] = activity_stability
    return out


RAW_COLUMNS = [
    'raw_volume_price', 'raw_trend_quality', 'raw_low_volatility_quality',
    'raw_kline_confirmation', 'raw_crowding_risk', 'raw_volatility_contraction_quality',
    'raw_breakout_confirmation', 'raw_pullback_support_quality', 'raw_liquidity_stability',
]


def ranked_features(features, memberships, start, end):
    """只对当日合格历史成分排名；缺失与无成交样本的去向全部保留。"""
    output = {}
    for date, part in features[(features['date'] >= start) & (features['date'] <= end)].groupby('date', sort=True):
        historical = memberships[date]
        if len(historical['members']) != 300 or not historical.get('versionDates') or any(version > date for version in historical['versionDates']):
            raise ValueError(date + '历史沪深300成分不完整或来自未来')
        members = [row['code'].split('.')[-1] for row in historical['members']]
        if len(set(members)) != 300 or any(row.get('updateDate', '9999') > date for row in historical['members']):
            raise ValueError(date + '历史成分重复或来源时点无效')
        part = part[part['code'].isin(members)].copy()
        if len(part) != len(members) or part['code'].duplicated().any():
            raise ValueError(date + '历史成分行情覆盖不完整')
        eligible, excluded = [], []
        for index, row in part.iterrows():
            reason = None
            if row['isST'] != '0':
                reason = 'historical_ST'
            elif row['listedSessions'] < 60:
                reason = 'listed_less_than_60_sessions'
            elif row['tradestatus'] != '1' or row['amount'] <= 0 or row['volume'] <= 0:
                reason = 'historical_nontrading'
            elif not np.isfinite(row['turnover']) or row['turnover'] < 0:
                reason = 'source_missing_or_invalid:turnover'
            else:
                missing = [column for column in RAW_COLUMNS if not np.isfinite(row[column])]
                if missing:
                    reason = 'missing_required_feature:' + ','.join(missing)
            if reason:
                excluded.append({'code': row['code'], 'reason': reason})
            else:
                eligible.append(index)
        good = part.loc[eligible].copy()
        for factor, raw in zip(BASE_FACTORS, RAW_COLUMNS):
            good[factor] = good[raw].rank(pct=True, method='average')
        output[date] = {'members': sorted(members), 'eligible': good, 'excluded': excluded,
                        'membershipAvailableAt': max(historical['versionDates']) + 'T15:00:00+08:00'}
    if sorted(output) != sorted(day for day in memberships if start <= day <= end):
        raise ValueError('未完整生成请求区间逐日因子')
    return output


def build_history(core, source_paths, start, end):
    rows = []
    numeric = ['open', 'high', 'low', 'close', 'preclose', 'volume', 'amount']
    for code, stock in sorted(core['stocks'].items()):
        record = json.loads(source_paths[stock['security']].read_text(encoding='utf-8'))
        supplied = record['rows']
        if len({row['date'] for row in supplied}) != len(supplied):
            raise ValueError(code + '换手率来源日期重复')
        turns = {row['date']: row for row in supplied}
        adjustments = sorted(stock['adjustments'], key=lambda row: row['dividOperateDate'])
        for raw in stock['bars']:
            day = raw['date']
            if day > end:
                continue
            row = {'date': day, 'code': code, 'turnover': np.nan, 'isST': raw['isST'], 'tradestatus': raw['tradestatus'],
                   'listedSessions': raw['listedSessions'] if 'listedSessions' in raw else sum(stock['ipoDate'] <= date <= day for date in core['calendar'])}
            for key in numeric:
                value = raw.get(key)
                row[key] = float(value) if value not in ['', None] else (0. if key in ['volume', 'amount'] and raw['tradestatus'] == '0' else np.nan)
            row['raw_close'] = row['close']
            if start <= day <= end:
                source = turns.get(day)
                if not source or source['code'] != stock['security'] or source['isST'] != raw['isST'] or source['tradestatus'] != raw['tradestatus'] or abs(float(source['close']) - row['raw_close']) > .00001:
                    raise ValueError(code + ' ' + day + ' 换手率来源与冻结行情身份、价格或交易状态冲突')
                if source['turn'] != '':
                    row['turnover'] = float(source['turn'])
            factor = 1.
            for adjustment in adjustments:
                if adjustment['dividOperateDate'] > day:
                    break
                factor = float(adjustment['backAdjustFactor'])
            if not np.isfinite(factor) or factor <= 0:
                raise ValueError(code + '复权因子无效')
            for key in ['open', 'high', 'low', 'close', 'preclose']:
                row[key] *= factor
            rows.append(row)
    return pd.DataFrame(rows)


def build_snapshots(core, source_path, source_paths, start, end, provenance=None):
    provenance = provenance or {}
    registry = json.loads(REGISTRY.read_text(encoding='utf-8'))
    history = build_history(core, source_paths, start, end)
    days = ranked_features(raw_features(history), core['memberships'], start, end)
    actual_dates = [day for day in core['calendar'] if start <= day <= end]
    if not actual_dates:
        raise ValueError('请求区间没有实际交易日')
    first = core['calendar'].index(actual_dates[0])
    if first < 61:
        raise ValueError('因子预热不足61个交易日')
    base = core['calendar'][first - 1]
    stocks = {}
    for code, stock in core['stocks'].items():
        bars = []
        for raw in stock['bars']:
            if not base <= raw['date'] <= end:
                continue
            converted = {**raw, 'code': code}
            for key in ['open', 'high', 'low', 'close', 'preclose', 'volume', 'amount']:
                converted[key] = float(raw[key])
            converted['listedSessions'] = raw['listedSessions'] if 'listedSessions' in raw else sum(stock['ipoDate'] <= day <= raw['date'] for day in core['calendar'])
            bars.append(converted)
        stocks[code] = {**{key: value for key, value in stock.items() if key != 'bars'}, 'bars': bars}
    implementation_files = [ROOT / registry['source'], REGISTRY, Path(__file__), ROOT / 'tools/prepare_ohlcv_pool_backtests.py']
    sources = [fingerprint(source_path), *[fingerprint(path) for _, path in sorted(source_paths.items())], *[fingerprint(path) for path in implementation_files]]
    formula_hash = hashlib.sha256(json.dumps([fingerprint(path) for path in implementation_files], sort_keys=True).encode()).hexdigest()
    snapshots = []
    for spec in registry['strategies']:
        factors = {}
        for date, data in days.items():
            rows = []
            for _, row in data['eligible'].iterrows():
                values = {factor: float(row[factor]) for factor in spec['factors']}
                values.update(close=float(row['raw_close']), money=float(row['amount']))
                rows.append({'code': row['code'], 'dataAsOf': date + 'T15:00:00+08:00', 'availableAt': date + 'T18:30:00+08:00', 'values': values})
            if len(rows) < 30:
                raise ValueError(date + '有效截面不足原研究要求的30只')
            factors[date] = {'asOf': date + 'T18:30:00+08:00', 'sourceVersion': formula_hash,
                             'membershipSource': provenance.get('membershipSource', 'BaoStock逐日query_hs300_stocks；保留原300只成员及所有排除原因'),
                             'membershipAvailableAt': data['membershipAvailableAt'], 'members': data['members'], 'rows': rows, 'excluded': data['excluded']}
        snapshots.append({'schema': 'pool-backtest-snapshot.v1', 'strategyId': spec['id'], 'variant': registry['variant'],
                          'universe': {'id': 'csi300', 'membership': 'point_in_time'}, 'period': {'start': start, 'end': end},
                          'calendar': [day for day in core['calendar'] if day <= end], 'stocks': stocks,
                          'benchmark': {'id': '000300.XSHG', 'source': provenance.get('benchmarkSource', 'BaoStock sh.000300原始价格指数'), 'rows': [{'date': row['date'], 'close': float(row['close'])} for row in core['benchmark'] if base <= row['date'] <= end]},
                          'factorSnapshots': factors, 'factorWarmupStart': core['calendar'][0], 'sourceFiles': sources, 'sourceScriptSha256': formula_hash,
                          'sourcePolicy': provenance.get('sourcePolicy', '原AkShare研究脚本的六个日线组合公式，使用BaoStock沪深300逐日历史成分、原价、截至当日生效的后复权因子及补采换手率重建。截面仅含当日可交易、非ST、上市满60交易日且特征完整成员；缺失显式排除。未使用future_return标签或全样本市场分层；非原AkShare全样本收益复现。18:30为历史重建可见时点，不代表逐条原始发布时间；日线开盘撮合为模拟。'),
                          'createdAt': datetime.now(timezone.utc).isoformat()})
    return snapshots
