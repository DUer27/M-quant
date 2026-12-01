# -*- coding: utf-8 -*-
"""核心量价趋势策略 v1：聚宽策略回测版，生成于 2026-12-01。

使用：将本文件全文粘贴到聚宽「策略研究」的 Python3 股票策略中。
首次对照：2026-11-02 至 2026-11-13，初始资金 1000000 元，按天回测。
首次交易最早在 11 月 3 日；不要放到只做因子研究的 Notebook 中。

保留 M-quant historical_ohlcv_rank_v1 的原始七因子公式、门槛、候选池
平均秩评分、5 交易日调仓、收盘定股数和次日开盘执行规则。
行情、历史成分、复权、账户和最终成交由聚宽提供，不导入旧净值。
本文件不依赖仓库其他文件；末尾原公式以源码快照原样内嵌。
费用默认沿用 2026 年 11 月的本地运行参数，跨年代使用应先调整费用。
兼容性修订：开盘记录当日 is_st，收盘复用同日状态，不依赖盘后 get_extras。
修订 r3：使用聚宽按日期返回的完整指数成分，不强制接口必须恰好300只。
修订 r4：证券代码先统一文本编码，再验证格式；行情与证券主表同步处理。
修订 r5：固定Python内置函数，避免jqdata导出的NumPy同名函数覆盖生成器判断。
修订 r6：先按已知上市日期剔除上市前对齐空行，再检查上市后的停牌状态。
修订 r7：数值校验统一使用values.astype(float)，兼容没有to_numpy的旧版pandas。
修订 r8：科创板市价单显式传保护价；仅查询实际存在的持仓，避免空持仓警告。
"""
from jqdata import *
import builtins as _py
import math
import numpy as np
import pandas as pd

# 必须放在jqdata通配导入之后。np.any(generator)不等价于内置any(generator)，
# np.min/np.max的第二个位置参数也不是内置min/max的第二个比较值。
# 七因子原表达式和执行规则均以Python内置函数的语义为准。
from builtins import (
    abs, all, any, bool, bytearray, bytes, dict, enumerate, float, getattr,
    int, isinstance, len, list, max, min, range, round, set, sorted,
    str, sum, tuple, type, zip,
)


STRATEGY_ID = 'core_volume_price_trend_v1'
VARIANT = 'joinquant_historical_ohlcv_rank_v1'
SOURCE_RUN_ID = 'f0471b22-d8af-41fd-8533-ea43f04520d7'
SOURCE_FORMULA_SHA256 = '54ca6046567a40ad03179f030fb4fcfea17c1fada565af89917eb886d473f4b4'
COMPATIBILITY_VERSION = 'jq-compat-20261201-r8'

INDEX_CODE = '000300.XSHG'
EXPECTED_MEMBERS = 300
MIN_CROSS_SECTION = 80
HISTORY_BARS = 300
MIN_HISTORY_BARS = 126  # 原公式 ma250(min_periods=125) 加方向差分。
MIN_LISTED_TRADING_DAYS = 60
PRICE_BATCH_SIZE = 20
REBALANCE_EVERY = 5
SELECTION_COUNT = 30
MAX_HOLDINGS = 30
TARGET_EXPOSURE = 1.0
MAX_SINGLE_WEIGHT = 0.10
SIGNAL_VOLUME_CAP = 0.01
COMMISSION_RATE = 0.00025
MIN_COMMISSION = 5.0
STAMP_DUTY_SELL_RATE = 0.0005
TRANSFER_FEE_RATE = 0.00001
SLIPPAGE_BPS = 5.0

FACTOR_WEIGHTS = {
    'volume_price_confirmation': 0.35,
    'trend_alignment': 0.30,
    'technical_composite': 0.15,
    'kline_event_score': 0.10,
    'crowding_risk': -0.20,
    'volume_price_divergence_risk': -0.15,
    'trend_extension_risk': -0.10,
}
ENTRY_THRESHOLDS = {
    'trend_alignment_min': 0.60,
    'volume_price_confirmation_min': 0.60,
    'crowding_risk_max': 0.55,
    'volume_price_divergence_risk_max': 0.45,
    'trend_extension_risk_max': 0.75,
}


def initialize(context):
    set_benchmark(INDEX_CODE)
    set_option('use_real_price', True)
    set_option('avoid_future_data', True)
    # 本脚本另以「信号日已知原始成交量的 1%」限制下单股数。
    # 聚宽还会应用自身成交量撮合规则，该规则不能完全关闭。
    set_option('order_volume_ratio', 1.0)
    # 聚宽无独立过户费字段，故映射到双向交易税字段，避免并入最低佣金。
    set_order_cost(OrderCost(
        open_tax=TRANSFER_FEE_RATE,
        close_tax=STAMP_DUTY_SELL_RATE + TRANSFER_FEE_RATE,
        open_commission=COMMISSION_RATE,
        close_commission=COMMISSION_RATE,
        close_today_commission=0,
        min_commission=MIN_COMMISSION,
    ), type='stock')
    # PriceRelatedSlippage 参数是双边价差；单边 5bp 需传入 10bp。
    set_slippage(PriceRelatedSlippage(2 * SLIPPAGE_BPS / 10000.0), type='stock')
    log.set_level('order', 'error')
    g.session_index = 0
    g.pending = {}
    g.submitted = []
    g.last_close = None
    g.last_open = None
    g.overnight_quantities = {}
    g.last_selected_count = 0
    g.session_st = None
    run_daily(market_open, time='09:30', reference_security=INDEX_CODE)
    run_daily(market_close, time='15:30', reference_security=INDEX_CODE)
    log.info('运行版本：%s；核心量价 v1；首个回测日收盘选股，下一交易日开盘执行。'
             % COMPATIBILITY_VERSION)


def _position_amount(context, code, closeable=False):
    positions = context.portfolio.positions
    if code not in positions.keys():
        return 0
    position = positions[code]
    if position is None:
        return 0
    return int(position.closeable_amount if closeable else position.total_amount)


def _trade_quantity(code, value, side='buy', held=0):
    """沿用本地板块数量规则；聚宽仍对订单作最终合法性检查。"""
    number = code.split('.')[0]
    minimum, step = (200, 1) if number.startswith('688') else (100, 100)
    quantity = int(math.floor(max(0, value) / step)) * step
    if side == 'sell' and held > 0 and value >= held:
        return int(held)
    return quantity if quantity >= minimum else 0


def _max_order_quantity(code):
    number = code.split('.')[0]
    if number.startswith('688'):
        return 50000
    if number.startswith('30'):
        return 150000
    return 1000000


def _normalise_security_code(value):
    """兼容字节串、NumPy字符串及可序列化文本对象；不推断或改写证券身份。"""
    try:
        if isinstance(value, (_py.bytes, bytearray, np.bytes_)):
            text = value.decode('ascii')
        else:
            text = _py.str(value)
    except (UnicodeError, TypeError, ValueError) as exc:
        raise ValueError('[JQ_CODE_ENCODING] 类型=%s.%s，值=%r，无法读取证券代码：%s'
                         % (type(value).__module__, type(value).__name__, value, exc))
    text = text.strip()
    parts = text.split('.')
    if (len(parts) != 2 or len(parts[0]) != 6
            or any(char not in '0123456789' for char in parts[0])
            or len(parts[1]) != 4 or any(char not in 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' for char in parts[1])):
        raise ValueError('[JQ_CODE_FORMAT] 类型=%s.%s，值=%r，文本=%r；需要六位代码.交易所后缀。'
                         % (type(value).__module__, type(value).__name__, value, text))
    return text


def _normalise_price(frame, codes, signal_day, listing_dates=None):
    if frame is None or len(frame) == 0:
        raise ValueError('%s 行情为空，不生成替代信号。' % signal_day)
    frame = frame.copy()
    if 'time' not in frame.columns:
        frame = frame.reset_index()
        if 'index' in frame.columns:
            frame = frame.rename(columns={'index': 'time'})
    if 'code' not in frame.columns and 'security' in frame.columns:
        frame = frame.rename(columns={'security': 'code'})
    if 'code' not in frame.columns and len(codes) == 1:
        frame['code'] = codes[0]
    required = ['time', 'code', 'open', 'high', 'low', 'close', 'volume', 'money', 'paused']
    if any(key not in frame.columns for key in required):
        raise ValueError('聚宽行情返回结构缺字段：%s' % list(frame.columns))
    frame['code'] = frame['code'].map(_normalise_security_code)
    frame['date'] = pd.to_datetime(frame['time']).dt.normalize()
    if frame['date'].isna().any() or (frame['date'] > pd.Timestamp(signal_day)).any():
        raise ValueError('行情含无效日期或未来日期。')
    if frame.duplicated(['code', 'date']).any() or set(frame['code']) != set(codes):
        raise ValueError('行情含重复日期、缺失证券或池外证券。')
    # 聚宽多标的行情会对齐交易日，上市前的OHLCV/paused可能全部为NaN。
    # 这些不是上市后的缺行情，必须先按已知IPO日期裁切，不能把paused填成0。
    if listing_dates is not None:
        if any(code not in listing_dates for code in codes):
            raise ValueError('[JQ_LISTING_DATE_MISSING] 行情裁切缺少请求证券的上市日期。')
        starts = {code: pd.Timestamp(listing_dates[code]).normalize() for code in codes}
        if any(pd.isna(day) or day > pd.Timestamp(signal_day) for day in starts.values()):
            raise ValueError('[JQ_LISTING_DATE_INVALID] 行情裁切使用的上市日期无效。')
        keep = frame['date'] >= frame['code'].map(starts)
        frame = frame.loc[keep].copy()
        if set(frame['code']) != set(codes):
            raise ValueError('[JQ_NO_LISTED_HISTORY] 剔除上市前记录后有证券缺少上市后行情。')
    invalid_pause = frame['paused'].isna() | ~frame['paused'].isin([0, 1, False, True])
    if invalid_pause.any():
        examples = []
        for row in frame.loc[invalid_pause].head(5).to_dict('records'):
            examples.append('%s@%s paused=%r open=%r volume=%r 上市日=%s'
                            % (row['code'], row['date'].strftime('%Y-%m-%d'), row['paused'],
                               row['open'], row['volume'],
                               listing_dates.get(row['code']) if listing_dates is not None else '未提供'))
        raise ValueError('[JQ_PAUSED_INVALID] 版本=%s，信号日=%s；上市后停牌状态缺失或非0/1；%s'
                         % (COMPATIBILITY_VERSION, signal_day, '；'.join(examples)))
    # 只在来源明确停牌时将空量额按 0 解释；缺失交易数据不能补零。
    for key in ['volume', 'money']:
        mask = (frame['paused'] == 1) & frame[key].isna()
        frame.loc[mask, key] = 0.0
    return frame


def _fetch_price(codes, signal_day, count, fq, listing_dates=None):
    parts = []
    for offset in range(0, len(codes), PRICE_BATCH_SIZE):
        batch = codes[offset:offset + PRICE_BATCH_SIZE]
        frame = get_price(
            batch, end_date=signal_day, count=count, frequency='daily',
            fields=['open', 'high', 'low', 'close', 'volume', 'money', 'paused'],
            skip_paused=False, fq=fq, panel=False, fill_paused=True,
        )
        parts.append(_normalise_price(frame, batch, signal_day, listing_dates=listing_dates))
    return pd.concat(parts, ignore_index=True)


def _index_members(signal_day):
    """指数名称中的300不是接口返回数量保证；保留当日完整成员列表。"""
    result = get_index_stocks(INDEX_CODE, date=signal_day)
    details = '版本=%s，日期=%s，指数=%s' % (COMPATIBILITY_VERSION, signal_day, INDEX_CODE)
    if result is None or isinstance(result, (_py.str, _py.bytes)):
        raise ValueError('[JQ_MEMBERS_INVALID] %s，成分接口返回类型=%s。'
                         % (details, type(result).__name__))
    returned = list(result)
    members = []
    for number, value in enumerate(returned):
        try:
            members.append(_normalise_security_code(value))
        except ValueError as exc:
            raise ValueError('[JQ_MEMBERS_INVALID] %s，返回%s条，第%s条无效：%s'
                             % (details, len(returned), number + 1, exc))
    unique = set(members)
    if len(unique) != len(members):
        duplicates = sorted(code for code in unique if members.count(code) > 1)
        raise ValueError('[JQ_MEMBERS_DUPLICATE] %s，返回%s条、唯一%s只、重复=%s。'
                         % (details, len(members), len(unique), ','.join(duplicates[:10])))
    if len(members) < MIN_CROSS_SECTION:
        raise ValueError('[JQ_MEMBERS_TOO_SMALL] %s，实际返回%s只，原公式要求至少%s只。'
                         % (details, len(members), MIN_CROSS_SECTION))
    # 不取前300只、不补足、不替换为今天的成分；下游ST和上市条件照旧。
    log.info('历史成分检查：%s，实际%s只，使用全部成员。' % (details, len(members)))
    return sorted(members)


def _capture_session_st(context):
    """在回测当天开盘读取 is_st；仅缓存布尔值，不跨日缓存行情对象。"""
    signal_day = context.current_dt.date()
    members = _index_members(signal_day)
    current = get_current_data()
    flags = {}
    for code in members:
        value = current[code].is_st
        if pd.isna(value) or value not in (False, True, 0, 1):
            raise ValueError('%s %s 开盘 ST 状态无效，不能按非 ST 处理。' % (signal_day, code))
        flags[code] = bool(value)
    g.session_st = {'date': signal_day.isoformat(), 'members': members, 'flags': flags}


def load_signal_inputs(signal_day):
    """历史接口锚定信号日；ST 使用本次回测同日开盘已知的状态。"""
    members = _index_members(signal_day)
    st = getattr(g, 'session_st', None)
    if (not isinstance(st, dict) or st.get('date') != signal_day.isoformat()
            or st.get('members') != members or set(st.get('flags', {})) != set(members)):
        raise ValueError('%s 缺少匹配当日全部历史成分的开盘 ST 快照，请从回测首日重新运行。' % signal_day)
    if any(not isinstance(value, bool) for value in st['flags'].values()):
        raise ValueError('当日开盘 ST 快照含无效状态，停止而非取消 ST 过滤。')
    securities = get_all_securities(types=['stock'], date=signal_day).copy()
    securities.index = pd.Index([_normalise_security_code(code) for code in securities.index])
    if securities.index.duplicated().any():
        raise ValueError('证券主表代码规范化后重复，不能合并或任意取一条。')
    if any(code not in securities.index for code in members):
        raise ValueError('历史成分缺少证券主表。')
    listing_dates = {}
    for code in members:
        listed = pd.Timestamp(securities.loc[code, 'start_date'])
        if pd.isna(listed) or listed.date() > signal_day:
            raise ValueError('%s 上市日期无效。' % code)
        listing_dates[code] = listed.normalize()
    calendar = pd.DatetimeIndex(get_trade_days(end_date=signal_day, count=HISTORY_BARS))
    if len(calendar) < MIN_HISTORY_BARS or calendar[-1].date() != signal_day:
        raise ValueError('交易日历缺失或因子预热不足。')
    eligible = [code for code in members
                if not st['flags'][code]
                and listing_dates[code] <= calendar[-MIN_LISTED_TRADING_DAYS]]
    if len(eligible) < MIN_CROSS_SECTION:
        raise ValueError('合格历史截面不足 %s 只，停止而非改用固定名单。' % MIN_CROSS_SECTION)
    # use_real_price=True 下，收盘时的 pre 序列锚定当前信号日复权。
    # 只查询截至信号日的历史，保留停牌行，避免跳行改变滚动均线。
    history = _fetch_price(eligible, signal_day, HISTORY_BARS, 'pre', listing_dates=listing_dates)
    for code, part in history.groupby('code'):
        expected = calendar[calendar >= listing_dates[code]]
        if len(part) < MIN_HISTORY_BARS or set(part['date']) != set(expected):
            raise ValueError('%s 预热不足或历史交易日缺失。' % code)
    if set(history['code']) != set(eligible):
        raise ValueError('剔除上市前空行后有成员缺失，停止生成信号。')
    values = history[['open', 'high', 'low', 'close', 'volume', 'money']].values.astype(float)
    if not np.isfinite(values).all() or (values[:, :4] <= 0).any() or (values[:, 4:] < 0).any():
        raise ValueError('历史量价存在缺失值或非法值。')
    raw = _fetch_price(eligible, signal_day, 1, None)
    if len(raw) != len(eligible) or not (raw['date'] == pd.Timestamp(signal_day)).all():
        raise ValueError('信号日原价截面不完整。')
    raw_values = raw[['close', 'volume']].values.astype(float)
    if not np.isfinite(raw_values).all() or (raw_values[:, 0] <= 0).any() or (raw_values[:, 1] < 0).any():
        raise ValueError('信号日原价或成交量无效。')
    return eligible, history, raw.set_index('code')


def rank_candidates(factors):
    keys = list(FACTOR_WEIGHTS)
    if factors['code'].duplicated().any() or not np.isfinite(factors[keys].values.astype(float)).all():
        raise ValueError('七因子不完整或证券重复。')
    limits = ENTRY_THRESHOLDS
    candidates = factors[
        (factors['trend_alignment'] >= limits['trend_alignment_min'])
        & (factors['volume_price_confirmation'] >= limits['volume_price_confirmation_min'])
        & (factors['crowding_risk'] <= limits['crowding_risk_max'])
        & (factors['volume_price_divergence_risk'] <= limits['volume_price_divergence_risk_max'])
        & (factors['trend_extension_risk'] <= limits['trend_extension_risk_max'])
    ].copy()
    candidates['score'] = 0.0
    # 必须先过门槛，再只在候选池内做平均秩；负因子是 1-rank。
    for key, weight in FACTOR_WEIGHTS.items():
        rank = candidates[key].rank(method='average', pct=True)
        candidates['score'] += abs(weight) * (rank if weight >= 0 else 1.0 - rank)
    return candidates.sort_values(['score', 'code'], ascending=[False, True]).reset_index(drop=True)


def build_signal(context, signal_day):
    eligible, history, raw = load_signal_inputs(signal_day)
    factors = calculate_original_factors(history, {pd.Timestamp(signal_day): set(eligible)})
    if len(factors) != len(eligible) or set(factors['code']) != set(eligible):
        raise ValueError('原公式未为每个合格成员生成因子。')
    ranked = rank_candidates(factors)
    selected = list(ranked.head(min(SELECTION_COUNT, MAX_HOLDINGS))['code'])
    weight = min(TARGET_EXPOSURE / len(selected), MAX_SINGLE_WEIGHT) if selected else 0.0
    equity = float(context.portfolio.total_value)
    if not np.isfinite(equity) or equity <= 0:
        raise ValueError('账户资产无效。')
    # 退出当日指数/合格池的旧持仓仍需卖出，故追加查询其信号日原价。
    held = {code for code in context.portfolio.positions
            if _position_amount(context, code) > 0}
    missing = sorted(held - set(raw.index))
    if missing:
        extra = _fetch_price(missing, signal_day, 1, None)
        if len(extra) != len(missing) or not (extra['date'] == pd.Timestamp(signal_day)).all():
            raise ValueError('旧持仓缺少信号日原价。')
        if not np.isfinite(extra[['close', 'volume']].values.astype(float)).all():
            raise ValueError('旧持仓原价或量额缺失。')
        raw = pd.concat([raw, extra.set_index('code')])
    plan = {}
    selected_set = set(selected)
    for code in sorted(held | selected_set):
        quantity = _position_amount(context, code)
        close = float(raw.loc[code, 'close'])
        volume = float(raw.loc[code, 'volume'])
        if close <= 0 or volume < 0:
            raise ValueError('%s 目标定量所需原价或成交量无效。' % code)
        target = _trade_quantity(code, equity * weight / close) if code in selected_set else 0
        delta = target - quantity
        if not delta:
            continue
        side = 'buy' if delta > 0 else 'sell'
        amount = _trade_quantity(code, abs(delta), side, quantity)
        if amount:
            plan[code] = {
                'remaining': amount if delta > 0 else -amount,
                'daily_cap': _trade_quantity(code, volume * SIGNAL_VOLUME_CAP, side, quantity),
                'signal_date': signal_day.isoformat(),
            }
    return selected, plan, len(ranked)


def _account_for_fill(code, signed_fill):
    if code not in g.pending or abs(signed_fill) > abs(g.pending[code]['remaining']):
        raise ValueError('聚宽成交数量超出本地待执行意图。')
    g.pending[code]['remaining'] -= signed_fill
    if g.pending[code]['remaining'] == 0:
        del g.pending[code]


def market_open(context):
    today = context.current_dt.date()
    if g.last_open == today.isoformat():
        return
    if g.submitted:
        raise ValueError('前一交易日订单未对账，拒绝重复下单。')
    if g.session_index % REBALANCE_EVERY == 0:
        _capture_session_st(context)
    # 聚宽送转等导致隔夜股数变化时，撤销该证券按旧股数计算的剩余意图。
    for code, old in g.overnight_quantities.items():
        if _position_amount(context, code) != old and code in g.pending:
            del g.pending[code]
            log.info('%s 隔夜持仓股数变化，取消旧股数意图，等待下一调仓。' % code)
    quotes = get_current_data() if g.pending else None
    queue = sorted(list(g.pending), key=lambda code: (g.pending[code]['remaining'] > 0, code))
    for code in queue:
        if code not in g.pending:
            continue
        intent = g.pending[code]
        if intent['signal_date'] >= today.isoformat():
            raise ValueError('禁止在信号当日或未来信号之前成交。')
        quote = quotes[code]
        if quote.paused:
            continue
        price = float(quote.day_open)
        up, down = float(quote.high_limit), float(quote.low_limit)
        if not np.isfinite([price, up, down]).all() or price <= 0:
            raise ValueError('%s 开盘价或价格限制无效。' % code)
        buying = intent['remaining'] > 0
        execution_price = price * (1 + (1 if buying else -1) * SLIPPAGE_BPS / 10000.0)
        if (buying and (price >= up or execution_price >= up)) or (not buying and (price <= down or execution_price <= down)):
            continue
        side = 'buy' if buying else 'sell'
        held = _position_amount(context, code)
        amount = _trade_quantity(code, min(abs(intent['remaining']), intent['daily_cap']), side, held)
        if not buying:
            amount = _trade_quantity(code, min(amount, _position_amount(context, code, True)), side, held)
        else:
            step = 1 if code.startswith('688') else 100
            while amount > 0:
                gross = amount * execution_price
                required = gross + max(MIN_COMMISSION, gross * COMMISSION_RATE) + gross * TRANSFER_FEE_RATE
                if required <= float(context.portfolio.available_cash):
                    break
                amount = _trade_quantity(code, amount - step)
        # 每个证券当日总量共享 daily_cap，拆单不会放大成交量上限。
        left = amount
        while left > 0 and code in g.pending:
            chunk = min(left, _max_order_quantity(code))
            signed_quantity = chunk if buying else -chunk
            if code.startswith('688'):
                # 仍是市价单：保护边界使用已知当日涨/跌停价，不改成限价挂单。
                protection = up if buying else down
                if not 0 < protection < 10000:
                    raise ValueError('%s 科创板市价保护价无效：%s' % (code, protection))
                order_obj = order(code, signed_quantity, style=MarketOrderStyle(protection))
            else:
                order_obj = order(code, signed_quantity)
            if order_obj is None:
                break
            fill = int(order_obj.filled)
            if fill < 0 or fill > chunk:
                raise ValueError('聚宽订单返回非法成交数量。')
            if fill:
                _account_for_fill(code, fill if buying else -fill)
            g.submitted.append({'order_id': order_obj.order_id, 'code': code,
                                'sign': 1 if buying else -1, 'accounted': fill, 'requested': chunk})
            left -= chunk
            if fill < chunk:
                break
    g.last_open = today.isoformat()


def market_close(context):
    today = context.current_dt.date()
    if g.last_close == today.isoformat():
        return
    for open_order in get_open_orders().values():
        cancel_order(open_order)
    if g.submitted:
        orders = {str(key): value for key, value in get_orders().items()}
        for submitted in g.submitted:
            order_obj = orders.get(str(submitted['order_id']))
            if order_obj is None:
                raise ValueError('未能查询当日订单，停止而非重置剩余数量。')
            filled = int(order_obj.filled)
            delta = filled - submitted['accounted']
            if delta < 0 or filled > submitted['requested']:
                raise ValueError('当日订单成交对账异常。')
            if delta:
                _account_for_fill(submitted['code'], submitted['sign'] * delta)
        g.submitted = []
    if g.session_index % REBALANCE_EVERY == 0:
        # 先完成数据检查；失败直接报错，不用空名单伪装成正常空仓。
        selected, plan, candidate_count = build_signal(context, today)
        g.pending = plan
        g.last_selected_count = len(selected)
        log.info('%s 收盘信号：候选 %s 只，入选 %s 只；下个交易日开盘执行；%s'
                 % (today, candidate_count, len(selected), ','.join(selected)))
    g.overnight_quantities = {code: _position_amount(context, code)
                             for code in context.portfolio.positions
                             if _position_amount(context, code) > 0}
    record(持仓数=len(g.overnight_quantities), 入选数=g.last_selected_count,
           待执行证券数=len(g.pending), 现金比例=context.portfolio.available_cash / context.portfolio.total_value)
    g.session_index += 1
    g.last_close = today.isoformat()


# ORIGINAL_FACTOR_FORMULA_BEGIN
def clip01(value):
    return value.clip(lower=0, upper=1)

def bounded_peak_score(series, target, width):
    return clip01(1 - (series - target).abs() / width)

def safe_ratio(a, b):
    return a / b.replace(0, np.nan)

def rank_pct(series):
    return series.rank(pct=True)

def calculate_original_factors(price, universe_by_date):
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
    rows = []
    for day, universe in universe_by_date.items():
        part = price[(price['date'] == day) & price['code'].isin(universe)].copy()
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
        candle_quality = clip01(0.45 * close_position + 0.25 * bullish_body_score + 0.2 * lower_ratio + 0.1 * (1 - upper_ratio))
        upper_shadow_pressure = clip01(0.65 * upper_ratio + 0.35 * ((upper_ratio > lower_ratio) & (close_position < 0.55)).astype(float))
        trend_dir_score = 0.22 * (part['ma5_dir'] > 0).astype(float) + 0.18 * (part['ma13_dir'] > 0).astype(float) + 0.16 * (part['ma20_dir'] > 0).astype(float) + 0.14 * (part['ma30_dir'] > 0).astype(float) + 0.12 * (part['ma60_dir'] > 0).astype(float) + 0.1 * (part['ma120_dir'] > 0).astype(float) + 0.08 * (part['ma250_dir'] > 0).astype(float)
        trend_position_score = 0.24 * (part['close'] > part['ma5']).astype(float) + 0.2 * (part['close'] > part['ma13']).astype(float) + 0.17 * (part['close'] > part['ma20']).astype(float) + 0.14 * (part['close'] > part['ma30']).astype(float) + 0.11 * (part['close'] > part['ma60']).astype(float) + 0.08 * (part['close'] > part['ma120']).astype(float) + 0.06 * (part['close'] > part['ma250']).astype(float)
        trend_stack_score = 0.35 * (part['ma5'] > part['ma20']).astype(float) + 0.3 * (part['ma20'] > part['ma60']).astype(float) + 0.2 * (part['ma60'] > part['ma120']).astype(float) + 0.15 * (part['ma120'] > part['ma250']).astype(float)
        short_medium_spread = safe_ratio(part['ma5'], part['ma20'])
        medium_long_spread = safe_ratio(part['ma20'], part['ma60'])
        trend_maturity = clip01(0.55 * bounded_peak_score(short_medium_spread, 1.035, 0.11) + 0.45 * bounded_peak_score(medium_long_spread, 1.045, 0.13))
        price_ma_distance = safe_ratio(part['close'], part['ma20']) - 1
        trend_extension_risk = clip01(((price_ma_distance.abs() - 0.035) / 0.14).fillna(0.5))
        trend_alignment = clip01(0.3 * trend_dir_score + 0.25 * trend_position_score + 0.2 * trend_stack_score + 0.15 * trend_maturity + 0.1 * (1 - trend_extension_risk))
        volume_quality = bounded_peak_score(part['volume_ratio'], 1.8, 2.2)
        volume_support = clip01(0.36 * (part['mavol5_dir'] > 0).astype(float) + 0.28 * (part['mavol10_dir'] > 0).astype(float) + 0.2 * volume_quality + 0.16 * amount_rank)
        price_action_quality = clip01(0.34 * change_rank + 0.3 * close_position + 0.22 * bullish_body_score + 0.14 * (1 - upper_shadow_pressure))
        volume_price_sync = clip01(0.35 * ((part['change_pct'] > 0) & (close_position >= 0.62)).astype(float) + 0.25 * ((part['volume_ratio'] >= 0.8) & (part['volume_ratio'] <= 3.2)).astype(float) + 0.2 * amount_rank + 0.2 * ((part['mavol5_dir'] > 0) | (part['mavol10_dir'] > 0)).astype(float))
        volume_price_divergence_risk = clip01(0.3 * ((part['change_pct'] <= 0) & (volume_ratio_rank >= 0.65)).astype(float) + 0.25 * ((close_position <= 0.42) & (volume_ratio_rank >= 0.65)).astype(float) + 0.22 * upper_shadow_pressure + 0.13 * ((part['volume_ratio'] > 3.5) & (part['change_pct'] < 2)).astype(float) + 0.1 * ((part['amplitude'] > 10) & (close_position < 0.55)).astype(float))
        blowoff_penalty = clip01(0.5 * (part['volume_ratio'] > 4).astype(float) + 0.25 * (upper_ratio > 0.45).astype(float) + 0.25 * (part['amplitude'] > 12).astype(float))
        volume_price_confirmation = clip01(0.24 * volume_support + 0.22 * price_action_quality + 0.2 * volume_price_sync + 0.18 * trend_alignment + 0.08 * amount_rank + 0.08 * candle_quality - 0.22 * volume_price_divergence_risk - 0.1 * blowoff_penalty)
        transaction_crowding_risk = clip01(0.46 * volume_ratio_rank + 0.42 * amount_rank + 0.12 * (part['volume_ratio'] >= 3).astype(float))
        price_heat_risk = clip01(0.34 * change_rank + 0.26 * amplitude_rank + 0.22 * trend_extension_risk + 0.18 * (close_position >= 0.9).astype(float))
        candle_distribution_risk = clip01(0.45 * upper_shadow_pressure + 0.22 * ((close_position < 0.45) & (volume_ratio_rank > 0.65)).astype(float) + 0.18 * ((body_ratio <= 0.18) & (amplitude_rank > 0.65)).astype(float) + 0.15 * ((lower_ratio < 0.12) & (close_position < 0.35)).astype(float))
        crowding_risk = clip01(0.34 * transaction_crowding_risk + 0.24 * price_heat_risk + 0.2 * candle_distribution_risk + 0.16 * volume_price_divergence_risk + 0.06 * (part['change_pct'] >= 9.5).astype(float))
        signed_return = (part['close'] - part['open']) / part['open'].replace(0, np.nan)
        up_context = (part['close'] > part['ma20']) & (part['ma20_dir'] > 0)
        spinning_top = (body_ratio > 0.08) & (body_ratio <= 0.35) & (upper_ratio >= 0.2) & (lower_ratio >= 0.2)
        high_volume = (part['volume_ratio'] >= 1.5) | (volume_ratio_rank >= 0.8)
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
        kline_event_score += (doji & (lower_ratio >= 0.6) & (upper_ratio <= 0.12)).astype(float) * 2
        kline_event_score += (doji & (upper_ratio >= 0.6) & (lower_ratio <= 0.12)).astype(float) * -2
        intraday_strength = clip01(0.34 * change_rank + 0.26 * candle_quality + 0.16 * volume_quality + 0.14 * amount_rank + 0.1 * (1 - upper_ratio))
        technical_composite = clip01(0.3 * trend_alignment + 0.27 * volume_price_confirmation + 0.18 * intraday_strength + 0.1 * kline_event_score.rank(pct=True) - 0.15 * crowding_risk)
        out = part[['date', 'code', 'close']].copy()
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
# ORIGINAL_FACTOR_FORMULA_END
