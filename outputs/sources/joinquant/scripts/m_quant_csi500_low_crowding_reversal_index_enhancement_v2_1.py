# -*- coding: utf-8 -*-
"""中证500低拥挤反转指数增强试验版 v2.1（动态池修正版）。

用法：将本文件全文粘贴到聚宽「策略」的 Python3 回测中。

信号在前一交易日收盘后计算，订单在下一交易日开盘后提交，避免使用未来数据。
股票池每天用当天历史可见的中证500成分，因子只使用 OHLCV；这与仓库中的本地
OHLCV 代理口径一致，不声称复刻 JoinQuant 之外的基本面或资金流字段。
"""
from jqdata import *

import builtins as _py
import math
import numpy as np
import pandas as pd

# 聚宽环境的 jqdata 通配导入可能带入同名对象；明确恢复 Python 内置函数。
from builtins import (
    abs, any, bool, dict, enumerate, float, getattr, int, len, list, max,
    min, range, set, sorted, str, tuple,
)


INDEX_CODE = '000905.XSHG'
STRATEGY_ID = 'csi500_low_crowding_reversal_index_enhancement_v2_1'
COMPATIBILITY_VERSION = 'jq-lcr-v2.1-20261212-r1'

MAX_HOLDINGS = 10
TOP_N = 10
SIGNAL_BUFFER_N = 80
TREND_EXTEND_BUFFER_N = 40
MIN_HOLDING_DAYS = 1
BASE_HOLDING_DAYS = 5
MAX_HOLDING_DAYS = 20
HARD_MAX_HOLDING_DAYS = 60
TREND_EXTEND_MIN_RETURN = 0.03
STOP_LOSS_PCT = 0.08
TAKE_PROFIT_PCT = 0.12
TRAILING_STOP_PCT = 0.06
SCORE_DROP_PCT = 0.30
MAX_PARTICIPATION_PCT = 0.05

HISTORY_BARS = 130
MIN_HISTORY_BARS = 60
COMMISSION_RATE = 0.00025
MIN_COMMISSION = 5.0
STAMP_DUTY_SELL_RATE = 0.0005
TRANSFER_FEE_RATE = 0.00001
SLIPPAGE_BPS = 5.0


def initialize(context):
    set_benchmark(INDEX_CODE)
    set_option('use_real_price', True)
    set_option('avoid_future_data', True)
    # 聚宽按当日成交量限制订单参与率，和 v2.1 的 5% 容量约束保持一致。
    set_option('order_volume_ratio', MAX_PARTICIPATION_PCT)
    set_order_cost(OrderCost(
        open_tax=TRANSFER_FEE_RATE,
        close_tax=STAMP_DUTY_SELL_RATE + TRANSFER_FEE_RATE,
        open_commission=COMMISSION_RATE,
        close_commission=COMMISSION_RATE,
        close_today_commission=0,
        min_commission=MIN_COMMISSION,
    ), type='stock')
    # PriceRelatedSlippage 是双边价差，因此单边 5bp 传 10bp。
    set_slippage(PriceRelatedSlippage(2 * SLIPPAGE_BPS / 10000.0), type='stock')
    log.set_level('order', 'error')

    g.day_index = 0
    g.holdings = {}
    g.last_signal_day = None
    g.last_ranked = pd.DataFrame()

    # 09:35 已进入交易时段；因子仍固定使用 context.previous_date 的收盘数据。
    run_daily(rebalance, time='09:35', reference_security=INDEX_CODE)
    log.info('运行 %s；动态池、Top%d、Buffer%d。' % (COMPATIBILITY_VERSION, TOP_N, SIGNAL_BUFFER_N))


def _clip01(value):
    return value.clip(lower=0.0, upper=1.0)


def _rank_pct(series, higher_is_better=True):
    result = pd.to_numeric(series, errors='coerce').rank(pct=True, method='average')
    if not higher_is_better:
        result = 1.0 - result
    return result.fillna(0.5).clip(0.0, 1.0)


def _normalise_price_frame(frame):
    if frame is None or len(frame) == 0:
        return pd.DataFrame()
    frame = frame.copy()
    if 'time' not in frame.columns:
        frame = frame.reset_index()
        if 'index' in frame.columns and 'time' not in frame.columns:
            frame = frame.rename(columns={'index': 'time'})
    if 'code' not in frame.columns and 'security' in frame.columns:
        frame = frame.rename(columns={'security': 'code'})
    if 'time' not in frame.columns or 'code' not in frame.columns:
        return pd.DataFrame()
    frame['time'] = pd.to_datetime(frame['time'])
    frame['code'] = frame['code'].astype(str)
    return frame


def _get_members(signal_day):
    members = get_index_stocks(INDEX_CODE, date=signal_day.strftime('%Y-%m-%d'))
    if not members:
        return []
    return sorted(set(str(code) for code in members))


def _fetch_scores(members, signal_day):
    """计算信号日截面的低拥挤反转分数。"""
    if not members:
        return pd.DataFrame()
    raw = get_price(
        members,
        end_date=signal_day.strftime('%Y-%m-%d'),
        count=HISTORY_BARS,
        frequency='daily',
        fields=['open', 'high', 'low', 'close', 'volume', 'money'],
        skip_paused=False,
        fq='pre',
        panel=False,
    )
    price = _normalise_price_frame(raw)
    if price.empty:
        return pd.DataFrame()
    required = ['open', 'high', 'low', 'close', 'volume']
    if _py.any(field not in price.columns for field in required):
        return pd.DataFrame()
    if 'money' not in price.columns:
        price['money'] = price['close'] * price['volume']
    price = price[price['time'].dt.normalize() <= pd.Timestamp(signal_day)].copy()
    price = price.sort_values(['code', 'time'])
    grouped = price.groupby('code', group_keys=False)
    price['prev_close'] = grouped['close'].shift(1)
    price['change_pct'] = (price['close'] / price['prev_close'] - 1.0) * 100.0
    price['amount'] = price['money'].where(price['money'] > 0, price['close'] * price['volume'])
    price['ma5'] = grouped['close'].rolling(5, min_periods=3).mean().reset_index(level=0, drop=True)
    price['ma20'] = grouped['close'].rolling(20, min_periods=8).mean().reset_index(level=0, drop=True)
    price['ma60'] = grouped['close'].rolling(60, min_periods=20).mean().reset_index(level=0, drop=True)
    price['volume_ma20'] = grouped['volume'].rolling(20, min_periods=8).mean().reset_index(level=0, drop=True)
    price['amount_ma20'] = grouped['amount'].rolling(20, min_periods=8).mean().reset_index(level=0, drop=True)
    price['ma20_slope'] = price.groupby('code')['ma20'].diff(5)

    signal_date = pd.Timestamp(signal_day).normalize()
    part = price[price['time'].dt.normalize() == signal_date].copy()
    if part.empty:
        return pd.DataFrame()

    day_range = (part['high'] - part['low']).replace(0, np.nan)
    close_position = ((part['close'] - part['low']) / day_range).clip(0, 1).fillna(0.5)
    body_strength = ((part['close'] - part['open']) / part['open'].replace(0, np.nan)).fillna(0.0)
    upper_shadow = ((part['high'] - np.maximum(part['open'], part['close'])) / day_range).clip(0, 1).fillna(0.0)
    volume_ratio = part['volume'] / part['volume_ma20'].replace(0, np.nan)
    trend_alignment = _clip01(
        0.35 * (part['close'] > part['ma20']).astype(float)
        + 0.25 * (part['ma5'] > part['ma20']).astype(float)
        + 0.20 * (part['ma20'] > part['ma60']).astype(float)
        + 0.20 * (part['ma20_slope'] > 0).astype(float)
    )
    volume_price_confirmation = _clip01(
        0.30 * _rank_pct(volume_ratio)
        + 0.25 * _rank_pct(part['amount_ma20'])
        + 0.25 * close_position
        + 0.20 * _rank_pct(body_strength)
    )
    crowding_risk = _clip01(
        0.45 * _rank_pct(volume_ratio)
        + 0.30 * _rank_pct(part['change_pct'])
        + 0.25 * upper_shadow
    )
    mean_reversion_score = _clip01(
        0.36 * _rank_pct(part['change_pct'], higher_is_better=False)
        + 0.26 * (1.0 - trend_alignment)
        + 0.22 * _rank_pct(volume_ratio)
        + 0.16 * (1.0 - crowding_risk)
    )
    score = _clip01(
        0.34 * mean_reversion_score
        + 0.26 * (1.0 - crowding_risk)
        + 0.18 * _rank_pct(part['amount_ma20'])
        + 0.14 * _rank_pct(volume_ratio, higher_is_better=False)
        + 0.08 * close_position
    )
    part['strategy_score'] = score
    part['tradable'] = (
        (part['volume'].fillna(0) > 0)
        & part[['open', 'high', 'low', 'close']].notna().all(axis=1)
        & part[['ma5', 'ma20', 'ma60', 'volume_ma20', 'amount_ma20', 'change_pct']].notna().all(axis=1)
    )
    part = part[part['tradable']].copy()
    if part.empty:
        return part

    # 过滤信号日已知的停牌、ST 和退市风险标的。
    current = get_current_data()
    keep = []
    for code in part['code']:
        try:
            item = current[code]
            keep.append(not bool(item.paused) and not bool(item.is_st))
        except Exception:
            keep.append(True)
    part = part.loc[np.asarray(keep, dtype=bool)].copy()
    part = part.sort_values('strategy_score', ascending=False).reset_index(drop=True)
    part['rank'] = np.arange(1, len(part) + 1)
    return part


def _position_amount(context, code):
    position = context.portfolio.positions.get(code)
    if position is None:
        return 0
    return int(getattr(position, 'total_amount', 0) or 0)


def _last_price(code, fallback):
    try:
        value = float(get_current_data()[code].last_price)
        if math.isfinite(value) and value > 0:
            return value
    except Exception:
        pass
    return float(fallback)


def _exit_reason(holding, price_now, score_now, rank_now, holding_days):
    entry_price = float(holding.get('entry_price') or 0)
    entry_score = float(holding.get('entry_score') or 0)
    peak_price = max(float(holding.get('peak_price') or entry_price), price_now)
    holding['peak_price'] = peak_price
    if entry_price <= 0:
        return None
    ret_now = price_now / entry_price - 1.0
    peak_ret = peak_price / entry_price - 1.0
    drawdown = price_now / peak_price - 1.0 if peak_price > 0 else 0.0
    if holding_days >= HARD_MAX_HOLDING_DAYS:
        return 'hard_max_holding_days'
    if holding_days >= MIN_HOLDING_DAYS and ret_now <= -STOP_LOSS_PCT:
        return 'stop_loss'
    if (holding_days >= MIN_HOLDING_DAYS and peak_ret >= TAKE_PROFIT_PCT
            and drawdown <= -TRAILING_STOP_PCT):
        return 'take_profit_trailing'
    if holding_days < max(BASE_HOLDING_DAYS, MIN_HOLDING_DAYS):
        return None
    if rank_now is None or rank_now > SIGNAL_BUFFER_N:
        return 'signal_buffer_exit'
    trend_extend = (
        rank_now <= TREND_EXTEND_BUFFER_N
        and ret_now >= TREND_EXTEND_MIN_RETURN
        and drawdown > -TRAILING_STOP_PCT
    )
    if entry_score > 0 and score_now is not None:
        score_drop = 1.0 - float(score_now) / entry_score
        if score_drop >= SCORE_DROP_PCT and not trend_extend:
            return 'score_decay_exit'
    if holding_days >= MAX_HOLDING_DAYS and not trend_extend:
        return 'trend_health_timeout'
    return None


def _sync_unfilled_positions(context):
    """删除已不存在的状态，避免订单未成交时状态机虚构持仓。"""
    for code in list(g.holdings.keys()):
        if _position_amount(context, code) <= 0:
            del g.holdings[code]


def rebalance(context):
    signal_day = pd.Timestamp(context.previous_date).date()
    members = _get_members(signal_day)
    ranked = _fetch_scores(members, signal_day)
    if ranked.empty:
        log.warn('%s 无可用信号，跳过本次调仓。' % signal_day)
        return

    _sync_unfilled_positions(context)
    score_map = dict(zip(ranked['code'], ranked['strategy_score']))
    rank_map = dict(zip(ranked['code'], ranked['rank']))
    g.day_index += 1
    exits = []

    # 先处理退出，再使用释放的仓位槽位补入新信号。
    for code in list(g.holdings.keys()):
        holding = g.holdings[code]
        fallback = holding.get('last_price') or holding.get('entry_price')
        price_now = _last_price(code, fallback)
        holding['last_price'] = price_now
        holding_days = max(0, g.day_index - int(holding.get('entry_index', g.day_index)))
        reason = _exit_reason(holding, price_now, score_map.get(code), rank_map.get(code), holding_days)
        if reason:
            order_target_value(code, 0)
            exits.append('%s:%s' % (code, reason))
            del g.holdings[code]

    candidates = ranked.head(TOP_N)
    slots = max(MAX_HOLDINGS - len(g.holdings), 0)
    if slots > 0:
        target_value = context.portfolio.total_value / float(MAX_HOLDINGS)
        for row in candidates.itertuples():
            if slots <= 0:
                break
            code = row.code
            if code in g.holdings or _position_amount(context, code) > 0:
                continue
            order_target_value(code, target_value)
            g.holdings[code] = {
                'entry_index': g.day_index,
                'entry_signal_day': signal_day,
                'entry_price': float(row.close),
                'last_price': float(row.close),
                'peak_price': float(row.close),
                'entry_score': float(row.strategy_score),
                'entry_rank': int(row.rank),
            }
            slots -= 1

    g.last_signal_day = signal_day
    g.last_ranked = ranked[['code', 'close', 'strategy_score', 'rank']].head(SIGNAL_BUFFER_N)
    if exits:
        log.info('%s 退出 %s；当前持仓 %d。' % (signal_day, ','.join(exits), len(g.holdings)))
