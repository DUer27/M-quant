# M-quant JoinQuant historical strategy rebuild
# Strategy: 核心量价趋势策略 v1
# Generated: 2026-11-29T10:40:33.516Z
# Policy: 不生成虚构收益。本脚本只在 JoinQuant 研究环境读取真实历史 OHLCV，重建可由行情复现的因子，再做策略级样本检验。
#
# 使用方法：
# 1. 在 JoinQuant 研究环境新建 Python3 Notebook。
# 2. 粘贴并运行本脚本。
# 3. 复制最后打印的 JSON，回填到 M-quant 回测中心。
#
# 重要边界：
# - 这是 JoinQuant OHLCV 重建版，不等于 Yiwan 全字段原始因子。
# - 资金、筹码、暗盘等字段若 JoinQuant 无法提供，本脚本不会凭空补造。
# - 1日不进入正式策略筛选；主评估周期为 5/10/20 日。

import json
import math

import numpy as np
import pandas as pd

from jqdata import *


STRATEGY_ID = 'core_volume_price_trend_v1'
STRATEGY_NAME = "核心量价趋势策略 v1"
INDEX_CODE = '000300.XSHG'
PRICE_START = '2022-12-01'
FACTOR_START = '2024-01-01'
END_LIMIT = '2026-07-07'
HORIZONS = [5, 10, 20]
FACTOR_DAY_STEP = 5
MIN_CROSS_SECTION = 80
TOP_N = 30
FACTOR_IDS = [
  "volume_price_confirmation",
  "trend_alignment",
  "technical_composite",
  "kline_event_score",
  "crowding_risk",
  "volume_price_divergence_risk",
  "trend_extension_risk"
]
FACTOR_WEIGHTS = {
  "volume_price_confirmation": 0.35,
  "trend_alignment": 0.3,
  "technical_composite": 0.15,
  "kline_event_score": 0.1,
  "crowding_risk": -0.2,
  "volume_price_divergence_risk": -0.15,
  "trend_extension_risk": -0.1
}


def clip01(value):
    return value.clip(lower=0, upper=1)


def bounded_peak_score(series, target, width):
    return clip01(1 - (series - target).abs() / width)


def safe_ratio(a, b):
    return a / b.replace(0, np.nan)


def rank_pct(series):
    return series.rank(pct=True)


def normalize_price_frame(price):
    if price is None or len(price) == 0:
        return pd.DataFrame()
    df = price.copy()
    if 'time' not in df.columns:
        df = df.reset_index()
        if 'index' in df.columns and 'time' not in df.columns:
            df = df.rename(columns={'index': 'time'})
    if 'code' not in df.columns and 'security' in df.columns:
        df = df.rename(columns={'security': 'code'})
    df['date'] = pd.to_datetime(df['time']).dt.normalize()
    return df


def build_historical_factor_table():
    all_days = pd.to_datetime(get_trade_days(start_date=FACTOR_START, end_date=END_LIMIT))
    if len(all_days) <= max(HORIZONS) + 1:
        raise ValueError('历史交易日不足，无法做 5/10/20 日策略检验。')

    latest_trade_day = all_days[-1]
    usable_end = all_days[-max(HORIZONS) - 1]
    test_days = all_days[all_days <= usable_end][::FACTOR_DAY_STEP]
    if len(test_days) == 0:
        raise ValueError('没有可用测试日。')

    universe_by_date = {}
    securities = set()
    for day in test_days:
        stocks = get_index_stocks(INDEX_CODE, date=day.strftime('%Y-%m-%d'))
        universe_by_date[pd.Timestamp(day).normalize()] = set(stocks)
        securities.update(stocks)

    securities = sorted(securities)
    price = get_price(
        securities,
        start_date=PRICE_START,
        end_date=latest_trade_day.strftime('%Y-%m-%d'),
        frequency='daily',
        fields=['open', 'high', 'low', 'close', 'volume', 'money'],
        panel=False,
        fq='pre',
    )
    price = normalize_price_frame(price)
    if price.empty:
        raise ValueError('get_price 返回空数据。')

    price = price.sort_values(['code', 'date']).copy()
    group = price.groupby('code', group_keys=False)
    price['prev_close'] = group['close'].shift(1)
    price['change_pct'] = (price['close'] / price['prev_close'] - 1) * 100
    price['amplitude'] = (price['high'] - price['low']) / price['prev_close'].replace(0, np.nan) * 100
    price['volume_ma20'] = group['volume'].rolling(20, min_periods=10).mean().reset_index(level=0, drop=True)
    price['volume_ratio'] = price['volume'] / price['volume_ma20'].replace(0, np.nan)

    for window in [5, 10, 13, 20, 30, 60, 120, 250]:
        price['ma%d' % window] = group['close'].rolling(window, min_periods=max(5, window // 2)).mean().reset_index(level=0, drop=True)
        price['ma%d_dir' % window] = price.groupby('code')['ma%d' % window].transform(lambda s: s.diff())
    for window in [5, 10]:
        price['mavol%d' % window] = group['volume'].rolling(window, min_periods=max(3, window // 2)).mean().reset_index(level=0, drop=True)
        price['mavol%d_dir' % window] = price.groupby('code')['mavol%d' % window].transform(lambda s: s.diff())
    for horizon in HORIZONS:
        price['future_return_%d' % horizon] = group['close'].shift(-horizon) / price['close'] - 1

    rows = []
    for day, universe in universe_by_date.items():
        part = price[(price['date'] == day) & (price['code'].isin(universe))].copy()
        if len(part) < MIN_CROSS_SECTION:
            continue

        day_range = (part['high'] - part['low']).replace(0, np.nan)
        signed_body = (part['close'] - part['open']) / day_range
        body_ratio = ((part['close'] - part['open']).abs() / day_range).clip(0, 1).fillna(0)
        upper_ratio = ((part['high'] - np.maximum(part['open'], part['close'])) / day_range).clip(0, 1).fillna(0)
        lower_ratio = ((np.minimum(part['open'], part['close']) - part['low']) / day_range).clip(0, 1).fillna(0)
        close_position = ((part['close'] - part['low']) / day_range).clip(0, 1).fillna(0.5)

        change_rank = rank_pct(part['change_pct'])
        amplitude_rank = rank_pct(part['amplitude'])
        volume_ratio_rank = rank_pct(part['volume_ratio'])
        amount_rank = rank_pct(part['money'])

        bullish_body_score = clip01((signed_body + 1) / 2).fillna(0.5)
        candle_quality = clip01(0.45 * close_position + 0.25 * bullish_body_score + 0.20 * lower_ratio + 0.10 * (1 - upper_ratio))
        upper_shadow_pressure = clip01(0.65 * upper_ratio + 0.35 * (((upper_ratio > lower_ratio) & (close_position < 0.55)).astype(float)))

        trend_dir_score = (
            0.22 * (part['ma5_dir'] > 0).astype(float)
            + 0.18 * (part['ma13_dir'] > 0).astype(float)
            + 0.16 * (part['ma20_dir'] > 0).astype(float)
            + 0.14 * (part['ma30_dir'] > 0).astype(float)
            + 0.12 * (part['ma60_dir'] > 0).astype(float)
            + 0.10 * (part['ma120_dir'] > 0).astype(float)
            + 0.08 * (part['ma250_dir'] > 0).astype(float)
        )
        trend_position_score = (
            0.24 * (part['close'] > part['ma5']).astype(float)
            + 0.20 * (part['close'] > part['ma13']).astype(float)
            + 0.17 * (part['close'] > part['ma20']).astype(float)
            + 0.14 * (part['close'] > part['ma30']).astype(float)
            + 0.11 * (part['close'] > part['ma60']).astype(float)
            + 0.08 * (part['close'] > part['ma120']).astype(float)
            + 0.06 * (part['close'] > part['ma250']).astype(float)
        )
        trend_stack_score = (
            0.35 * (part['ma5'] > part['ma20']).astype(float)
            + 0.30 * (part['ma20'] > part['ma60']).astype(float)
            + 0.20 * (part['ma60'] > part['ma120']).astype(float)
            + 0.15 * (part['ma120'] > part['ma250']).astype(float)
        )
        short_medium_spread = safe_ratio(part['ma5'], part['ma20'])
        medium_long_spread = safe_ratio(part['ma20'], part['ma60'])
        trend_maturity = clip01(0.55 * bounded_peak_score(short_medium_spread, 1.035, 0.11) + 0.45 * bounded_peak_score(medium_long_spread, 1.045, 0.13))
        price_ma_distance = safe_ratio(part['close'], part['ma20']) - 1
        trend_extension_risk = clip01(((price_ma_distance.abs() - 0.035) / 0.14).fillna(0.5))
        trend_alignment = clip01(0.30 * trend_dir_score + 0.25 * trend_position_score + 0.20 * trend_stack_score + 0.15 * trend_maturity + 0.10 * (1 - trend_extension_risk))

        volume_quality = bounded_peak_score(part['volume_ratio'], 1.8, 2.2)
        volume_support = clip01(0.36 * (part['mavol5_dir'] > 0).astype(float) + 0.28 * (part['mavol10_dir'] > 0).astype(float) + 0.20 * volume_quality + 0.16 * amount_rank)
        price_action_quality = clip01(0.34 * change_rank + 0.30 * close_position + 0.22 * bullish_body_score + 0.14 * (1 - upper_shadow_pressure))
        volume_price_sync = clip01(
            0.35 * ((part['change_pct'] > 0) & (close_position >= 0.62)).astype(float)
            + 0.25 * ((part['volume_ratio'] >= 0.8) & (part['volume_ratio'] <= 3.2)).astype(float)
            + 0.20 * amount_rank
            + 0.20 * ((part['mavol5_dir'] > 0) | (part['mavol10_dir'] > 0)).astype(float)
        )
        volume_price_divergence_risk = clip01(
            0.30 * ((part['change_pct'] <= 0) & (volume_ratio_rank >= 0.65)).astype(float)
            + 0.25 * ((close_position <= 0.42) & (volume_ratio_rank >= 0.65)).astype(float)
            + 0.22 * upper_shadow_pressure
            + 0.13 * ((part['volume_ratio'] > 3.5) & (part['change_pct'] < 2)).astype(float)
            + 0.10 * ((part['amplitude'] > 10) & (close_position < 0.55)).astype(float)
        )
        blowoff_penalty = clip01(
            0.50 * (part['volume_ratio'] > 4).astype(float)
            + 0.25 * (upper_ratio > 0.45).astype(float)
            + 0.25 * (part['amplitude'] > 12).astype(float)
        )
        volume_price_confirmation = clip01(
            0.24 * volume_support
            + 0.22 * price_action_quality
            + 0.20 * volume_price_sync
            + 0.18 * trend_alignment
            + 0.08 * amount_rank
            + 0.08 * candle_quality
            - 0.22 * volume_price_divergence_risk
            - 0.10 * blowoff_penalty
        )

        transaction_crowding_risk = clip01(0.46 * volume_ratio_rank + 0.42 * amount_rank + 0.12 * (part['volume_ratio'] >= 3).astype(float))
        price_heat_risk = clip01(0.34 * change_rank + 0.26 * amplitude_rank + 0.22 * trend_extension_risk + 0.18 * (close_position >= 0.9).astype(float))
        candle_distribution_risk = clip01(
            0.45 * upper_shadow_pressure
            + 0.22 * ((close_position < 0.45) & (volume_ratio_rank > 0.65)).astype(float)
            + 0.18 * ((body_ratio <= 0.18) & (amplitude_rank > 0.65)).astype(float)
            + 0.15 * ((lower_ratio < 0.12) & (close_position < 0.35)).astype(float)
        )
        crowding_risk = clip01(0.34 * transaction_crowding_risk + 0.24 * price_heat_risk + 0.20 * candle_distribution_risk + 0.16 * volume_price_divergence_risk + 0.06 * (part['change_pct'] >= 9.5).astype(float))

        signed_return = (part['close'] - part['open']) / part['open'].replace(0, np.nan)
        up_context = (part['close'] > part['ma20']) & (part['ma20_dir'] > 0)
        spinning_top = (body_ratio > 0.08) & (body_ratio <= 0.35) & (upper_ratio >= 0.20) & (lower_ratio >= 0.20)
        high_volume = (part['volume_ratio'] >= 1.5) | (volume_ratio_rank >= 0.80)
        long_lower = (lower_ratio >= 0.55) & (upper_ratio <= 0.18) & (body_ratio <= 0.35)
        long_upper = (upper_ratio >= 0.55) & (lower_ratio <= 0.18) & (body_ratio <= 0.35)
        kline_event_score = pd.Series(0.0, index=part.index)
        kline_event_score += ((part['close'] > part['open']) & (upper_ratio <= 0.08) & (lower_ratio <= 0.08) & (body_ratio >= 0.82)).astype(float) * 2
        kline_event_score += ((part['close'] < part['open']) & (upper_ratio <= 0.08) & (lower_ratio <= 0.08) & (body_ratio >= 0.82)).astype(float) * -2
        kline_event_score += ((signed_return >= 0.05) & (body_ratio >= 0.65)).astype(float) * 2
        kline_event_score += ((signed_return <= -0.05) & (body_ratio >= 0.65)).astype(float) * 2
        kline_event_score += (long_lower & ~up_context).astype(float) * -3
        kline_event_score += (spinning_top & high_volume).astype(float) * -1
        kline_event_score += (long_lower & up_context).astype(float) * 2
        kline_event_score += (long_upper & up_context).astype(float) * 2
        doji = body_ratio <= 0.08
        kline_event_score += doji.astype(float) * 1
        kline_event_score += (doji & (lower_ratio >= 0.60) & (upper_ratio <= 0.12)).astype(float) * 2
        kline_event_score += (doji & (upper_ratio >= 0.60) & (lower_ratio <= 0.12)).astype(float) * -2

        intraday_strength = clip01(0.34 * change_rank + 0.26 * candle_quality + 0.16 * volume_quality + 0.14 * amount_rank + 0.10 * (1 - upper_ratio))
        technical_composite = clip01(0.30 * trend_alignment + 0.27 * volume_price_confirmation + 0.18 * intraday_strength + 0.10 * (kline_event_score.rank(pct=True)) - 0.15 * crowding_risk)

        out = part[['date', 'code', 'close'] + ['future_return_%d' % h for h in HORIZONS]].copy()
        out['technical_composite'] = technical_composite
        out['trend_alignment'] = trend_alignment
        out['volume_price_confirmation'] = volume_price_confirmation
        out['crowding_risk'] = crowding_risk
        out['volume_price_divergence_risk'] = volume_price_divergence_risk
        out['trend_extension_risk'] = trend_extension_risk
        out['kline_event_score'] = kline_event_score
        rows.append(out)

    if not rows:
        raise ValueError('没有形成可用策略样本。')
    return pd.concat(rows, ignore_index=True)


def cross_section_rank(series, higher_is_better=True):
    ranked = series.rank(pct=True, method='average')
    if not higher_is_better:
        ranked = 1 - ranked
    return ranked.fillna(0.5)


def apply_entry_rules(frame):
    part = frame.copy()
    if STRATEGY_ID == 'core_volume_price_trend_v1':
        part = part[part['trend_alignment'] >= 0.60]
        part = part[part['volume_price_confirmation'] >= 0.60]
        part = part[part['crowding_risk'] <= 0.55]
        part = part[part['volume_price_divergence_risk'] <= 0.45]
        part = part[part['trend_extension_risk'] <= 0.75]
    return part


def score_strategy(frame):
    scored = frame.copy()
    score = pd.Series(0.0, index=scored.index)
    active_factor_count = 0
    for factor, weight in FACTOR_WEIGHTS.items():
        if factor not in scored.columns:
            continue
        score += abs(weight) * cross_section_rank(scored[factor], higher_is_better=(weight >= 0))
        active_factor_count += 1
    scored['strategy_score'] = score
    scored['active_factor_count'] = active_factor_count
    return scored.sort_values('strategy_score', ascending=False)


def select_candidates(factor_table):
    selected = []
    diagnostics = []
    for date, frame in factor_table.groupby('date'):
        filtered = apply_entry_rules(frame)
        scored = score_strategy(filtered)
        picked = scored.head(TOP_N).copy()
        diagnostics.append({
            'date': pd.Timestamp(date).strftime('%Y-%m-%d'),
            'universe': int(frame.shape[0]),
            'after_entry_rules': int(filtered.shape[0]),
            'selected': int(picked.shape[0]),
        })
        if not picked.empty:
            selected.append(picked)
    if not selected:
        return pd.DataFrame(), diagnostics
    return pd.concat(selected, ignore_index=True), diagnostics


def summarize_strategy(candidates):
    summaries = []
    if candidates.empty:
        return summaries
    for horizon in HORIZONS:
        col = 'future_return_%d' % horizon
        values = candidates[col].replace([np.inf, -np.inf], np.nan).dropna()
        daily = candidates.groupby('date')[col].mean().replace([np.inf, -np.inf], np.nan).dropna()
        summaries.append({
            'result_type': 'strategy_backtest',
            'strategy_id': STRATEGY_ID,
            'strategy_name': STRATEGY_NAME,
            'horizon': horizon,
            'sample_dates': int(daily.shape[0]),
            'sample_trades': int(values.shape[0]),
            'mean_return': None if values.empty else float(values.mean()),
            'median_return': None if values.empty else float(values.median()),
            'positive_ratio': None if values.empty else float((values > 0).mean()),
            'daily_mean_return': None if daily.empty else float(daily.mean()),
            'daily_positive_ratio': None if daily.empty else float((daily > 0).mean()),
            'best_daily_return': None if daily.empty else float(daily.max()),
            'worst_daily_return': None if daily.empty else float(daily.min()),
            'avg_candidates_per_date': None if daily.empty else float(values.shape[0] / daily.shape[0]),
            'source': 'joinquant_historical_ohlcv_strategy_rebuild',
            'note': '策略级历史重建检验；5/10/20 日为主评估周期。OHLCV可复现因子，不包含无法取得的 Yiwan 暗盘/筹码原字段。',
        })
    return summaries


def run():
    factor_table = build_historical_factor_table()
    candidates, diagnostics = select_candidates(factor_table)
    summary = summarize_strategy(candidates)
    preview_cols = ['date', 'code', 'strategy_score', 'active_factor_count'] + [c for c in FACTOR_IDS if c in candidates.columns]
    preview = candidates[preview_cols].head(50).copy() if not candidates.empty else pd.DataFrame(columns=preview_cols)
    if 'date' in preview.columns:
        preview['date'] = preview['date'].dt.strftime('%Y-%m-%d')
    output = {
        'result_type': 'strategy_backtest',
        'strategy_id': STRATEGY_ID,
        'strategy_name': STRATEGY_NAME,
        'source': 'joinquant_historical_ohlcv_strategy_rebuild',
        'data_policy': '真实 JoinQuant OHLCV 重建；未生成任何虚构收益；非 Yiwan 全字段等价复刻。',
        'config': {
            'index_code': INDEX_CODE,
            'price_start': PRICE_START,
            'factor_start': FACTOR_START,
            'end_limit': END_LIMIT,
            'horizons': HORIZONS,
            'factor_day_step': FACTOR_DAY_STEP,
            'top_n': TOP_N,
            'factor_ids': FACTOR_IDS,
            'factor_weights': FACTOR_WEIGHTS,
        },
        'sample': {
            'factor_rows': int(factor_table.shape[0]),
            'candidate_rows': int(candidates.shape[0]) if candidates is not None else 0,
            'test_dates': int(factor_table['date'].nunique()),
            'selected_dates': int(candidates['date'].nunique()) if candidates is not None and not candidates.empty else 0,
        },
        'summary': summary,
        'diagnostics_tail': diagnostics[-20:],
        'candidate_preview': preview.to_dict(orient='records'),
    }
    print(json.dumps(output, ensure_ascii=False, indent=2))
    return output


result_json = run()
	