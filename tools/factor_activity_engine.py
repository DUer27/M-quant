#!/usr/bin/env python3
"""Offline OHLCV factor evidence and weekly candidate-policy replay.

This is a new research pipeline, not a reconstruction of legacy strategy scores.
All dates are completed daily bars; no source state is modified by this module.
"""
from __future__ import annotations

from copy import deepcopy
from datetime import date
import json
import math
from pathlib import Path
import re
import sys
from typing import Any

import numpy as np
import pandas as pd

from research_data_snapshot import CALENDAR_SOURCE, NO_MARKET_DATA, load_research_snapshot

HORIZON = 10
AUXILIARY_HORIZONS = (5, 20)
MAX_HORIZON = 20
FACTOR_DEFINITIONS = {
    'momentum': {'name': '价格动量', 'formula': 'close(t)/close(t-L)-1', 'fields': ['close'], 'meaning': '完整L日价格收益；原方向偏好上涨。'},
    'reversal': {'name': '短期反转', 'formula': 'close(t)/close(t-L)-1', 'fields': ['close'], 'meaning': '完整L日价格收益；默认负方向偏好近期下跌。'},
    'volatility': {'name': '历史波动', 'formula': 'std(log(close(t)/close(t-1)), L, ddof=1)*sqrt(252)', 'fields': ['close'], 'meaning': '完整L日年化历史波动；默认负方向偏好低波。'},
    'volume_stability': {'name': '成交量变异', 'formula': 'std(volume,L,ddof=1)/mean(volume,L)', 'fields': ['volume'], 'meaning': '完整L日成交量变异系数；默认负方向偏好稳定量能。'},
    'liquidity': {'name': '成交额流动性', 'formula': 'log1p(mean(amount,L))', 'fields': ['amount'], 'meaning': '完整L日平均成交额的对数；原方向偏好高成交额，默认不启用。'},
}
DEFAULT_CONFIG = {
    'schemaVersion': 'factor-activity.v1', 'asOf': None, 'windows': [60, 120, 252],
    'minCrossSection': 15, 'minPeriods': 40, 'trainPeriods': 252, 'holdoutPeriods': 60,
    'maxCorrelation': .9,
    'factors': [
        {'id': 'momentum', 'lookback': 20, 'direction': 1, 'enabled': True},
        {'id': 'reversal', 'lookback': 5, 'direction': -1, 'enabled': True},
        {'id': 'volatility', 'lookback': 20, 'direction': -1, 'enabled': True},
        {'id': 'volume_stability', 'lookback': 20, 'direction': -1, 'enabled': True},
        {'id': 'liquidity', 'lookback': 20, 'direction': 1, 'enabled': False},
    ],
    'policy': {'stepDown': .2, 'stepUp': .1, 'weakConfirmations': 2, 'recoveryConfirmations': 3},
    'simulation': {'initialCapital': None, 'topN': 10, 'commissionRate': .00025, 'minCommission': 5,
                   'sellTaxRate': .0005, 'slippageRate': .0005, 'riskBudget': .1,
                   'riskReduceAt': .06, 'riskExitAt': .09, 'recoveryStep': .1},
}
STATE_LABELS = {'insufficient': '近期证据不足', 'effective': '有效', 'weak': '衰弱', 'dormant': '休眠',
                'not_admitted': '未入池（训练未通过）', 'disabled': '未启用'}


def _number(value, name, low, high, integer=False, open_low=False):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f'{name}须为有限数值。')
    if integer and not isinstance(value, int):
        raise ValueError(f'{name}须为整数。')
    if not (low < value <= high if open_low else low <= value <= high):
        raise ValueError(f'{name}超出允许范围。')
    return value


def validated_config(input: dict | None) -> dict:
    """Merge partial settings with declared defaults, rejecting ambiguous values."""
    if input is None:
        input = {}
    if not isinstance(input, dict):
        raise ValueError('配置须为对象。')
    if set(input) - set(DEFAULT_CONFIG):
        raise ValueError('配置包含未知字段。')
    result = deepcopy(DEFAULT_CONFIG)
    for key, value in input.items():
        if key in ('policy', 'simulation'):
            if not isinstance(value, dict) or set(value) - set(result[key]):
                raise ValueError(f'{key}须为已定义字段的对象。')
            result[key].update(deepcopy(value))
        elif key == 'factors':
            if not isinstance(value, list) or not 1 <= len(value) <= len(FACTOR_DEFINITIONS):
                raise ValueError('因子须为非空、无重复的已定义因子列表。')
            seen = set()
            factors = []
            for item in value:
                if not isinstance(item, dict) or set(item) - {'id', 'lookback', 'direction', 'enabled'}:
                    raise ValueError('因子包含未知字段。')
                identity = item.get('id')
                if not isinstance(identity, str) or identity not in FACTOR_DEFINITIONS or identity in seen:
                    raise ValueError('因子ID无效或重复。')
                seen.add(identity)
                factor = deepcopy(next(f for f in DEFAULT_CONFIG['factors'] if f['id'] == identity))
                factor.update(item)
                factors.append(factor)
            result[key] = factors
        else:
            result[key] = deepcopy(value)
    if result['schemaVersion'] != 'factor-activity.v1':
        raise ValueError('不支持的配置版本。')
    if result['asOf'] == '':
        result['asOf'] = None
    as_of = result['asOf']
    if as_of is not None:
        if not isinstance(as_of, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', as_of):
            raise ValueError('asOf须为YYYY-MM-DD或null。')
        try:
            date.fromisoformat(as_of)
        except ValueError as exc:
            raise ValueError('asOf日期无效。') from exc
    windows = result['windows']
    if not isinstance(windows, list) or not 1 <= len(windows) <= 3:
        raise ValueError('windows须包含1至3个窗口。')
    for value in windows:
        _number(value, 'window', 20, 1000, integer=True)
    if windows != sorted(set(windows)):
        raise ValueError('窗口须互不重复且递增。')
    for key, low, high in [('minCrossSection', 5, 200), ('minPeriods', 20, min(windows)),
                           ('trainPeriods', 60, 1000), ('holdoutPeriods', 20, 500)]:
        _number(result[key], key, low, high, integer=True)
    _number(result['maxCorrelation'], 'maxCorrelation', .5, .9999)
    for factor in result['factors']:
        _number(factor['lookback'], 'lookback', 2, 252, integer=True)
        if isinstance(factor['direction'], bool) or factor['direction'] not in (-1, 1):
            raise ValueError('direction须为-1或1，分析过程中保持冻结。')
        if type(factor['enabled']) is not bool:
            raise ValueError('enabled须为布尔值。')
    if not any(factor['enabled'] for factor in result['factors']):
        raise ValueError('至少须启用一个候选因子。')
    policy = result['policy']
    for key in ('stepDown', 'stepUp'):
        _number(policy[key], key, 0, 1, open_low=True)
    for key in ('weakConfirmations', 'recoveryConfirmations'):
        _number(policy[key], key, 1, 20, integer=True)
    simulation = result['simulation']
    if simulation['initialCapital'] is not None:
        _number(simulation['initialCapital'], 'initialCapital', 1000, 1e10)
    _number(simulation['topN'], 'topN', 2, 50, integer=True)
    for key in ('commissionRate', 'sellTaxRate', 'slippageRate'):
        _number(simulation[key], key, 0, .02)
    _number(simulation['minCommission'], 'minCommission', 0, 1000)
    _number(simulation['riskBudget'], 'riskBudget', .1, .1)
    _number(simulation['riskReduceAt'], 'riskReduceAt', 0, .1, open_low=True)
    _number(simulation['riskExitAt'], 'riskExitAt', simulation['riskReduceAt'], .1, open_low=True)
    _number(simulation['recoveryStep'], 'recoveryStep', 0, 1, open_low=True)
    return result


def _iso(value):
    return pd.Timestamp(value).strftime('%Y-%m-%d') if value is not None else None


def _json_safe(value):
    if isinstance(value, dict):
        return {str(k): _json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe(v) for v in value]
    if isinstance(value, (pd.Timestamp, np.datetime64)):
        return _iso(value)
    if isinstance(value, (np.integer,)):
        return int(value)
    if isinstance(value, (np.floating, float)):
        return float(value) if math.isfinite(value) else None
    if isinstance(value, np.bool_):
        return bool(value)
    return value


def _load_legacy_source(project_root: Path, config: dict):
    runtime = project_root / 'outputs/live-market-data'
    try:
        status = json.loads((runtime / 'status.json').read_text(encoding='utf-8'))
        success = status['last_success']
        source = success['snapshot']
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise ValueError('缺少有效行情状态及last_success.snapshot。') from exc
    if not isinstance(source, str) or not source:
        raise ValueError('行情snapshot路径无效。')
    path = Path(source)
    if not path.is_absolute():
        path = project_root / path
    path = path.resolve()
    if not path.is_relative_to((project_root / 'outputs').resolve()):
        raise ValueError('行情快照必须位于项目outputs目录内。')
    if not path.is_file() or path.suffix.lower() != '.csv':
        raise ValueError('行情snapshot须为现有CSV文件。')
    try:
        calendar_raw = json.loads((runtime / 'calendar.json').read_text(encoding='utf-8'))
        values = calendar_raw['dates']
        if not isinstance(values, list) or not values or any(not isinstance(x, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', x) for x in values):
            raise ValueError('日历格式无效。')
        calendar = pd.DatetimeIndex(pd.to_datetime(values, errors='raise'))
        if calendar.has_duplicates or not calendar.is_monotonic_increasing:
            raise ValueError('日历必须互不重复且递增。')
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise ValueError('缺少真实、递增且唯一的市场交易日历。') from exc
    try:
        frame = pd.read_csv(path, encoding='utf-8-sig', dtype={'code': str})
    except (OSError, ValueError) as exc:
        raise ValueError('无法读取行情CSV。') from exc
    required = {'date', 'code', 'open', 'close', 'high', 'low', 'volume', 'amount'}
    if not required.issubset(frame.columns) or frame.empty:
        raise ValueError('行情缺少必要OHLCV及成交额字段。')
    frame['date'] = pd.to_datetime(frame['date'], errors='coerce')
    if frame['date'].isna().any():
        raise ValueError('行情日期格式无效。')
    # Truncate before choosing assets, date bounds, rolling features, or any labels.
    if config['asOf']:
        frame = frame.loc[frame['date'] <= pd.Timestamp(config['asOf'])].copy()
    if frame.empty:
        raise ValueError('asOf之前没有实际行情。')
    frame['code'] = frame['code'].str.strip().str.zfill(6)
    if frame['code'].isna().any() or not frame['code'].str.fullmatch(r'\d{6}').all():
        raise ValueError('行情股票代码无效。')
    if frame.duplicated(['date', 'code']).any():
        raise ValueError('行情包含重复日期/股票，不能任意保留一条。')
    if not frame['date'].isin(calendar).all():
        raise ValueError('行情包含真实市场日历以外的日期。')
    calendar = calendar[(calendar >= frame['date'].min()) & (calendar <= frame['date'].max())]
    numeric = ['open', 'close', 'high', 'low', 'volume', 'amount']
    for field in numeric:
        frame[field] = pd.to_numeric(frame[field], errors='coerce')
        frame.loc[~np.isfinite(frame[field]) | (frame[field] <= 0), field] = np.nan
    frame = frame.sort_values(['date', 'code']).reset_index(drop=True)
    sources = sorted(frame['source'].dropna().astype(str).unique().tolist()) if 'source' in frame else []
    data = {'source': ', '.join(sources) or 'status.last_success.snapshot', 'path': str(path.relative_to(project_root)),
            'calendarSource': calendar_raw.get('source', 'local calendar.json'),
            'adjustment': success.get('adjust', 'unknown'), 'volumeUnit': success.get('volume_unit', 'unknown')}
    return frame, calendar, data


def _load_source(project_root: Path, config: dict, market_data=NO_MARKET_DATA):
    if market_data is NO_MARKET_DATA:
        frame, calendar, data = _load_legacy_source(project_root, config)
    else:
        require_amount = any(f['enabled'] and f['id'] == 'liquidity' for f in config['factors'])
        frame, calendar, m = load_research_snapshot(project_root, market_data, 'factor-activity', require_amount)
        if config['asOf']:
            cutoff = pd.Timestamp(config['asOf'])
            frame = frame.loc[frame['date'] <= cutoff].copy()
            calendar = calendar[calendar <= cutoff]
            if frame.empty:
                raise ValueError('asOf之前没有实际行情。')
        data = {'source':m['source'], 'snapshotId':m['snapshotId'],
                'path':f"outputs/research-market-data/snapshots/{m['snapshotId']}/{m['dataPath']}",
                'calendarSource':CALENDAR_SOURCE, 'adjustment':m['adjustment'], 'volumeUnit':m['volumeUnit']}
    limitations = [
        '仅使用快照内的静态当前跟踪成分；缺少历史时点成分、退市及成分进出记录，存在存活和选择偏差。',
        '价格为回溯复权研究口径，非历史时点复权数据；复权因子可能含事后公司行动信息。',
        '未进行行业/市值中性化，成交额可能代理规模暴露；不等同于独立增量收益。',
        '因子为本次明确定义的5类OHLCV候选，不冒充既有策略或历史研究评分。',
    ]
    if len(calendar) and _iso(frame['date'].max()) < (config['asOf'] or _iso(frame['date'].max())):
        limitations.append('所选截止日晚于快照最后行情；报告以实际最后行情为截止，不延长日历或补价格。')
    data.update(firstDate=_iso(frame['date'].min()), lastDate=_iso(frame['date'].max()),
                assets=int(frame['code'].nunique()), rows=len(frame), limitations=limitations,
                missingPricePolicy='真实日历对齐，缺失价格保留缺失，不前向填充。')
    return frame, calendar, data


def _aligned_fields(frame: pd.DataFrame, calendar) -> dict[str, pd.DataFrame]:
    frame = frame.copy()
    frame['date'] = pd.to_datetime(frame['date'])
    calendar = pd.DatetimeIndex(calendar)
    columns = sorted(frame['code'].unique())
    fields = {}
    for name in ('open', 'close', 'high', 'low', 'volume', 'amount'):
        values = frame.pivot(index='date', columns='code', values=name).reindex(index=calendar, columns=columns)
        fields[name] = values.where(np.isfinite(values) & (values > 0))
    return fields


def _factor_exposures(fields: dict, config: dict) -> dict[str, pd.DataFrame]:
    """Calendar-complete lookbacks, directed cross-sectional rank z-scores."""
    close = fields['close']
    result = {}
    for factor in config['factors']:
        identity, lookback = factor['id'], factor['lookback']
        if identity in ('momentum', 'reversal'):
            raw = (close / close.shift(lookback) - 1).where(close.rolling(lookback + 1).count() == lookback + 1)
        elif identity == 'volatility':
            raw = np.log(close / close.shift(1)).rolling(lookback, min_periods=lookback).std(ddof=1) * math.sqrt(252)
        elif identity == 'volume_stability':
            volume = fields['volume']
            raw = volume.rolling(lookback, min_periods=lookback).std(ddof=1) / volume.rolling(lookback, min_periods=lookback).mean()
        else:
            raw = np.log1p(fields['amount'].rolling(lookback, min_periods=lookback).mean())
        rank = raw.rank(axis=1, method='average', na_option='keep')
        scale = rank.std(axis=1, ddof=0).where(lambda x: x > 1e-12)
        score = rank.sub(rank.mean(axis=1), axis=0).div(scale, axis=0) * factor['direction']
        result[identity] = score.where(np.isfinite(score))
    return result


def _forward_labels(fields: dict, horizon: int) -> pd.DataFrame:
    """t+1 open to t+h close, valid only with all intervening close/volume bars."""
    close, opened, volume = fields['close'], fields['open'], fields['volume']
    complete = (close.notna() & volume.notna()).astype(float).rolling(horizon, min_periods=horizon).sum().shift(-horizon) == horizon
    return (close.shift(-horizon) / opened.shift(-1) - 1).where(complete & opened.shift(-1).notna())


def _rank_ic(exposure: pd.DataFrame, labels: pd.DataFrame, min_cross_section: int) -> pd.Series:
    valid = exposure.notna() & labels.notna()
    x = exposure.where(valid).rank(axis=1, method='average')
    y = labels.where(valid).rank(axis=1, method='average')
    x = x.sub(x.mean(axis=1), axis=0)
    y = y.sub(y.mean(axis=1), axis=0)
    covariance = (x * y).sum(axis=1, min_count=1)
    denominator = np.sqrt(x.pow(2).sum(axis=1, min_count=1) * y.pow(2).sum(axis=1, min_count=1))
    values = covariance / denominator.where(denominator > 1e-12)
    return values.where(valid.sum(axis=1) >= min_cross_section).clip(-1, 1)


def _hac_summary(series: pd.Series, window: int, horizon: int) -> dict:
    """Newey-West mean variance with calendar-position lags, preserving NaN gaps.

    The caller supplies a complete market-calendar index; a window is a span
    of market dates, not the last N nonmissing values. Missing pairs contribute
    no covariance; the finite observation count scales the mean variance.
    """
    values = series.iloc[-window:].to_numpy(dtype=float)
    finite = np.isfinite(values)
    count = int(finite.sum())
    result = {'window': int(window), 'count': count, 'mean': None, 'standardError': None,
              'ciLow': None, 'ciHigh': None, 'positiveRatio': None,
              'firstSignalDate': _iso(series.index[-len(values)]) if len(values) else None,
              'lastSignalDate': _iso(series.index[-1]) if len(values) else None,
              'calendarPeriods': len(values), 'hacLag': horizon - 1}
    if count == 0:
        return result
    mean = float(values[finite].mean())
    result.update(mean=mean, positiveRatio=float((values[finite] > 0).mean()))
    if count < 2:
        return result
    residual = np.where(finite, values - mean, 0.)
    variance_sum = float(residual @ residual)
    bandwidth = horizon - 1
    for lag in range(1, min(bandwidth, len(values) - 1) + 1):
        # Do not drop NaNs and accidentally turn separated dates into neighbors.
        pairs = finite[lag:] & finite[:-lag]
        variance_sum += 2 * (1 - lag / (bandwidth + 1)) * float((residual[lag:][pairs] * residual[:-lag][pairs]).sum())
    standard_error = math.sqrt(max(0., variance_sum) / count ** 2)
    result.update(standardError=standard_error, ciLow=mean - 1.96 * standard_error, ciHigh=mean + 1.96 * standard_error)
    return result


def _training_selection(exposures, ics, calendar, config):
    """Fixed historical origin: no holdout values choose factors or directions."""
    active = [f for f in config['factors'] if f['enabled']]
    warmup = max((f['lookback'] for f in active), default=0)
    end_position = warmup + config['trainPeriods'] - 1
    label_position = end_position + MAX_HORIZON
    evaluation_position = label_position + 1
    ready = evaluation_position < len(calendar)
    signal_end = calendar[min(end_position, len(calendar) - 1)]
    selection = {}
    training = {'start': _iso(calendar[min(warmup, len(calendar)-1)]), 'end': _iso(signal_end),
                'labelEnd': _iso(calendar[label_position]) if label_position < len(calendar) else None,
                'holdoutStart': _iso(calendar[evaluation_position]) if ready else None,
                'eligibleFactors': [], 'status': 'candidate_frozen' if ready else 'insufficient',
                'trainPeriods': config['trainPeriods'], 'holdoutPeriods': config['holdoutPeriods'],
                'holdoutRole': 'minimum_forward_evaluation',
                'holdoutDescription': 'holdoutPeriods是预留最小时间外长度；模拟从固定留出起点延伸至当前实际行情，不只截取该长度。',
                'availablePeriods': max(0, len(calendar)-evaluation_position),
                'requiredPeriods': config['holdoutPeriods'], 'requiredLabelMaturityPeriods': MAX_HORIZON,
                'maximumLabelHorizon': MAX_HORIZON, 'purgeTradingDays': MAX_HORIZON,
                'selectionPolicy': '固定历史起点训练；20日最长标签成熟后才开始留出；训练期正向HAC区间、前后半期方向及截面冗余门禁，方向不反转。',
                'parameterStatus': 'candidate_unvalidated', 'factorTrials': len(active)}
    for factor in config['factors']:
        identity = factor['id']
        summary = _hac_summary(ics[identity].loc[training['start']:training['end']], config['trainPeriods'], HORIZON)
        if not factor['enabled']:
            selection[identity] = {'status': 'disabled', 'reason': '配置未启用。', 'trainingEvidence': summary}
        elif not ready or summary['count'] < config['minPeriods']:
            selection[identity] = {'status': 'insufficient', 'reason': '训练及20日标签隔离未完成，或有效截面期数不足。', 'trainingEvidence': summary}
        else:
            sample = ics[identity].loc[training['start']:training['end']]
            midpoint = len(sample) // 2
            halves = [sample.iloc[:midpoint].mean(), sample.iloc[midpoint:].mean()]
            stable = all(pd.notna(x) and x > 0 for x in halves)
            coverage = summary['count'] / max(1, len(sample))
            if coverage < .6:
                status, reason = 'insufficient', '训练期有效截面覆盖低于候选门槛60%。'
            elif summary['ciLow'] is None or summary['ciLow'] <= 0 or not stable:
                status, reason = 'rejected', '训练原方向未同时通过正向HAC区间及前后半期同向门禁；不自动反向。'
            else:
                status, reason = 'candidate', '通过候选训练门禁；尚未证明时间外增量收益或成本后价值。'
            selection[identity] = {'status': status, 'reason': reason, 'trainingEvidence': summary,
                                   'coverage': coverage, 'halfMeans': halves}
    admitted = []
    # Fixed configured order makes the redundancy rule reproducible; no holdout ranking.
    for factor in active:
        identity = factor['id']
        if selection[identity]['status'] != 'candidate':
            continue
        correlations = {}
        redundant = None
        for previous in admitted:
            dates = exposures[identity].loc[training['start']:training['end']].index
            a, b = exposures[identity].loc[dates], exposures[previous].loc[dates]
            corr = _rank_ic(a, b, config['minCrossSection']).abs().mean()
            correlations[previous] = float(corr) if pd.notna(corr) else None
            if pd.notna(corr) and corr > config['maxCorrelation']:
                redundant = previous
                break
        selection[identity]['trainingCorrelations'] = correlations
        if redundant:
            selection[identity].update(status='redundant', reason=f'训练截面绝对相关超过门槛，与{redundant}重复。')
        else:
            admitted.append(identity)
    training['eligibleFactors'] = admitted
    base = {f['id']: (1. / len(admitted) if f['id'] in admitted else 0.) for f in config['factors']}
    return training, selection, base


def _weekly_replay(ics, base_weights, config, calendar, evaluation_start):
    """First session of each ISO week; only labels matured at that close exist."""
    calendar = pd.DatetimeIndex(calendar)
    decisions, weights = [], {}
    multipliers = {identity: (1. if weight > 0 else 0.) for identity, weight in base_weights.items()}
    states = {identity: 'insufficient' for identity in base_weights}
    counters = {identity: {'weak': 0, 'recovery': 0} for identity in base_weights}
    last_confirmation_dates = {identity: None for identity in base_weights}
    if evaluation_start is None:
        return decisions, weights, states
    start = pd.Timestamp(evaluation_start)
    for position, day in enumerate(calendar):
        week = (day.isocalendar().year, day.isocalendar().week)
        if day < start:
            continue
        # A partial first evaluation week is not a new market week.
        # Compare against the full source calendar, including pre-holdout bars.
        if position > 0:
            previous_day = calendar[position - 1]
            previous_week = (previous_day.isocalendar().year, previous_day.isocalendar().week)
            if week == previous_week:
                continue
        matured_end = position - HORIZON
        for identity, base in base_weights.items():
            if base <= 0:
                continue
            before = multipliers[identity]
            available = ics[identity].reindex(calendar).iloc[:max(0, matured_end+1)]
            summary = _hac_summary(available, config['windows'][0], HORIZON)
            finite = available.dropna()
            signal_date = finite.index[-1] if len(finite) else None
            expected_signal_date = calendar[matured_end] if matured_end >= 0 else None
            last_confirmation = last_confirmation_dates[identity]
            fresh = (signal_date is not None and signal_date == expected_signal_date
                     and (last_confirmation is None or signal_date > last_confirmation))
            reason = '有效成熟样本或精度不足；不据此宣称失效或恢复，保持乘数。'
            if not fresh:
                states[identity] = 'insufficient'
                counters[identity] = {'weak': 0, 'recovery': 0}
                reason = ('成熟证据断供：最新有效IC未到本次期望成熟信号日，或未晚于上次确认日；'
                          '无隐含容忍期，重置连续确认并保持乘数。')
            elif summary['count'] < config['minPeriods'] or summary['standardError'] is None:
                states[identity] = 'insufficient'
                counters[identity] = {'weak': 0, 'recovery': 0}
            elif summary['ciHigh'] < 0:
                last_confirmation_dates[identity] = signal_date
                counters[identity]['weak'] += 1
                counters[identity]['recovery'] = 0
                if counters[identity]['weak'] >= config['policy']['weakConfirmations']:
                    multipliers[identity] = max(0., before - config['policy']['stepDown'])
                    states[identity] = 'dormant' if multipliers[identity] <= 1e-12 else 'weak'
                    reason = '成熟10日RankIC的HAC上界低于零，连续周确认后按候选上限降权。'
                else:
                    reason = '负向证据尚未达到连续周确认次数，保持乘数。'
            elif summary['ciLow'] > 0:
                last_confirmation_dates[identity] = signal_date
                counters[identity]['recovery'] += 1
                counters[identity]['weak'] = 0
                if counters[identity]['recovery'] >= config['policy']['recoveryConfirmations']:
                    multipliers[identity] = min(1., before + config['policy']['stepUp'])
                    states[identity] = 'effective'
                    reason = '成熟10日RankIC的HAC下界高于零，连续周确认后按候选上限恢复。'
                else:
                    reason = '正向证据尚未达到连续周恢复确认次数，保持乘数。'
            else:
                states[identity] = 'insufficient'
                counters[identity] = {'weak': 0, 'recovery': 0}
            multipliers[identity] = min(1., max(0., multipliers[identity]))
            label_end = calendar[calendar.get_loc(signal_date) + HORIZON] if signal_date is not None else None
            decisions.append({'date': _iso(day), 'factorId': identity, 'state': states[identity],
                              'beforeMultiplier': before, 'afterMultiplier': multipliers[identity],
                              'reason': reason, 'labelEndDate': _iso(label_end),
                              'lastMaturedSignalDate': _iso(signal_date),
                              'expectedMaturedSignalDate': _iso(expected_signal_date),
                              'actualMaturedSignalDate': _iso(signal_date),
                              'evidenceCount': summary['count'], 'targetMultiplier': (0. if states[identity] in ('weak', 'dormant') else 1. if states[identity] == 'effective' else before)})
        weights[_iso(day)] = {identity: base * multipliers[identity] for identity, base in base_weights.items()}
    return decisions, weights, states


def _simulation(frame, exposures, weights_by_date, base_weights, config, calendar, evaluation_start):
    if config['simulation']['initialCapital'] is None:
        return {'status': 'needs_capital', 'mode': 'research_adjusted_units', 'groups': [],
                'limitations': ['初始资金未配置，净收益、费用金额、资金账本和容量验证待配置；不填零收益。']}
    if evaluation_start is None:
        return {'status': 'insufficient_data', 'mode': 'research_adjusted_units', 'groups': [],
                'limitations': ['训练及20日标签隔离尚未完成，不能开始时间外资金模拟。']}
    try:
        from factor_activity_simulation import run_comparisons
    except ModuleNotFoundError as exc:
        if exc.name != 'factor_activity_simulation':
            raise
        return {'status': 'unavailable', 'mode': 'research_adjusted_units', 'groups': [],
                'limitations': ['研究模拟模块尚不可用。']}
    from factor_strategy_evidence import evaluate_strategy
    simulation = run_comparisons(frame, exposures, weights_by_date, base_weights, config, calendar, evaluation_start)
    for group in simulation.get('groups', []):
        group['strategyEvidence'] = evaluate_strategy(group, horizon=HORIZON, risk_budget=config['simulation']['riskBudget'])
    return simulation


def analyze(project_root, config=None, market_data=NO_MARKET_DATA) -> dict:
    config = validated_config(config)
    root = Path(project_root).resolve()
    frame, calendar, data = _load_source(root, config, market_data)
    fields = _aligned_fields(frame, calendar)
    exposures = _factor_exposures(fields, config)
    labels = {h: _forward_labels(fields, h) for h in (5, HORIZON, 20)}
    ics = {f['id']: _rank_ic(exposures[f['id']], labels[HORIZON], config['minCrossSection']) for f in config['factors']}
    training, selections, base = _training_selection(exposures, ics, calendar, config)
    decisions, weights, states = _weekly_replay(ics, base, config, calendar, training['holdoutStart'])
    # Training selection is fully known at this close, before the first holdout open.
    if training['labelEnd'] is not None and training['holdoutStart'] is not None:
        weights = {training['labelEnd']: dict(base), **weights}
    factors = []
    for factor in config['factors']:
        identity = factor['id']
        available = ics[identity].iloc[:max(0, len(calendar)-HORIZON)]
        observations = available.dropna()
        last_signal = observations.index[-1] if len(observations) else None
        last_label_end = calendar[calendar.get_loc(last_signal) + HORIZON] if last_signal is not None else None
        latest = next((d for d in reversed(decisions) if d['factorId'] == identity), None)
        multiplier = latest['afterMultiplier'] if latest else (1. if base[identity] > 0 else 0.)
        windows = [_hac_summary(available, w, HORIZON) for w in config['windows']]
        auxiliary = []
        for horizon in AUXILIARY_HORIZONS:
            auxiliary_ic = _rank_ic(exposures[identity], labels[horizon], config['minCrossSection']).iloc[:max(0,len(calendar)-horizon)]
            auxiliary.append({'horizon': horizon, 'role': '辅助诊断，不参与方向选择或实时调权',
                              'windows': [_hac_summary(auxiliary_ic, w, horizon) for w in config['windows']]})
        cross = (exposures[identity].notna() & labels[HORIZON].notna()).sum(axis=1)
        records = []
        for day in available.index:
            count = int(cross.loc[day])
            denominator = int(exposures[identity].loc[day].notna().sum())
            records.append({'date': _iso(day), 'labelEndDate': _iso(calendar[calendar.get_loc(day)+HORIZON]),
                            'rankIC': ics[identity].loc[day], 'assets': count,
                            'labelCoverage': count / denominator if denominator else None})
        evidence = [
            f"方向{factor['direction']:+d}在整个回放中冻结，负向证据不触发反向交易。",
            '10日标签为下一市场交易日开盘至第10市场交易日收盘；5/20日仅为预先规定辅助诊断。',
            'HAC采用9阶Bartlett权重并保留真实市场日期缺期；置信区间为渐近诊断，未校正反复监测与多重试验。',
            '窗口、资格门槛、确认次数和每周步长均为待验证候选，预测证据不等于扣费后组合增量。',
        ]
        monitoring_state = states[identity]
        if not factor['enabled']:
            monitoring_state = 'disabled'
        elif base[identity] <= 0:
            monitoring_state = 'not_admitted'
            evidence.append('训练期资格未准入，未参与本轮自动调权；近期统计仍单独展示，未入池不代表近期无预测力。重选须另作独立研究，不能用后来的收益改写本次训练选择。')
        factors.append({'id': identity, 'name': FACTOR_DEFINITIONS[identity]['name'],
                        'state': monitoring_state, 'stateLabel': STATE_LABELS[monitoring_state],
                        'stateScope': '候选因子统计活性，尚未证明时间外组合增量。',
                        'baseWeight': base[identity], 'multiplier': multiplier, 'effectiveWeight': base[identity]*multiplier,
                        'lastMaturedDate': _iso(last_signal), 'lastMaturedLabelEndDate': _iso(last_label_end),
                        'windows': windows, 'eligibility': selections[identity], 'evidence': evidence,
                        'definition': {**FACTOR_DEFINITIONS[identity], 'lookback': factor['lookback'], 'direction': factor['direction'],
                                       'standardization': '当日截面平均秩中心化并除以截面秩标准差；常数截面保留缺失。'},
                        'auxiliary': auxiliary, 'dailyEvidence': records})
    warnings = ['全部参数及资格/活性门槛为候选假设，尚未证明最优或通过最终时间外验证。',
                '10%最大回撤为设计预算，不保证成交或真实回撤上限。',
                '训练资格仅为预测与冗余初筛；行业/市值控制、成本敏感性、组合增量和多重试验校正尚未完成。']
    if data['assets'] < config['minCrossSection']:
        warnings.append('行情股票数低于最小截面要求，不能形成有效预测证据。')
    if not training['eligibleFactors']:
        warnings.append('没有因子通过冻结训练候选门禁；基础权重全部为零，不自动归一化补满风险。')
    if training['holdoutStart']:
        holdout = calendar[calendar >= pd.Timestamp(training['holdoutStart'])]
        if len(holdout) < config['holdoutPeriods'] + MAX_HORIZON:
            warnings.append('预留时间外窗口尚未完整兑现20日辅助标签，不能宣布验证通过。')
    else:
        warnings.append('训练及20日最长标签隔离尚未完成，不能开始时间外模拟。')
    simulation = _simulation(frame, exposures, weights, base, config, calendar, training['holdoutStart'])
    return _json_safe({'status': 'ok' if training['status'] == 'candidate_frozen' else 'insufficient_data',
                       'asOf': _iso(calendar[-1]), 'config': config, 'data': data, 'training': training,
                       'factors': factors, 'decisions': decisions, 'simulation': simulation, 'warnings': warnings,
                       'horizon': HORIZON, 'auxiliaryHorizons': list(AUXILIARY_HORIZONS),
                       'weightsByDate': weights,
                       'candidatePolicy': {'weeklyReview': '每个ISO周首个实际交易日收盘复核，下一交易日开盘最早执行。',
                                           'trainingCoverageFloor': .6, 'qualification': '正向HAC下界>0且训练前后半期均值>0；按配置顺序剔除高度相关因子。',
                                           'weak': '近期主窗口HAC上界<0，按连续周确认渐降。',
                                           'recovery': '近期主窗口HAC下界>0，按连续周确认渐增。',
                                           'status': 'candidate_unvalidated'}})


def main():
    try:
        request = json.load(sys.stdin)
        if not isinstance(request, dict) or set(request) - {'projectRoot', 'config', 'action', 'marketData'} or request.get('action', 'analyze') != 'analyze':
            raise ValueError('仅接受analyze请求。')
        if not isinstance(request.get('projectRoot'), str):
            raise ValueError('projectRoot须为项目路径。')
        report = analyze(request['projectRoot'], request.get('config'), request.get('marketData', NO_MARKET_DATA))
        json.dump(report, sys.stdout, ensure_ascii=False, allow_nan=False)
        sys.stdout.write('\n')
    except (ValueError, OSError, KeyError, TypeError) as exc:
        json.dump({'status': 'error', 'error': str(exc)}, sys.stdout, ensure_ascii=False, allow_nan=False)
        sys.stdout.write('\n')
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
