"""Descriptive strategy evidence from marked NAV and the research trade ledger.

This module never fits a future probability, changes a rule, fills missing marks,
or treats cash observations as independent successes. No engine imports are used.
"""
from datetime import date
import math


SCHEMA_VERSION = 'strategy-evidence.v1'


def _finite(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        value = float(value)
        return value if math.isfinite(value) else None
    except (OverflowError, ValueError):
        return None


def _date(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = date.fromisoformat(value)
        return value if parsed.isoformat() == value else None
    except ValueError:
        return None


def _same(left, right):
    return math.isclose(left, right, rel_tol=1e-8, abs_tol=1e-6)


def _hac(values, lag):
    """Mean uncertainty with fixed curve-date positions and missing residuals zero.

    Missing positions remain in the sequence. The denominator is the number of
    finite observations squared, matching the factor activity engine's HAC form.
    """
    samples = [value for value in values if _finite(value) is not None]
    result = dict(mean=None, standardError=None, ciLow=None, ciHigh=None,
                  calendarPeriods=len(values), count=len(samples), hacLag=lag)
    if not samples:
        return result
    try:
        mean = math.fsum(samples) / len(samples)
        result['mean'] = _finite(mean)
        if len(samples) < 2 or result['mean'] is None:
            return result
        residual = [value - mean if _finite(value) is not None else 0. for value in values]
        variance = math.fsum(value * value for value in residual)
        for offset in range(1, min(lag, len(values) - 1) + 1):
            variance += 2. * (1. - offset / (lag + 1.)) * math.fsum(
                residual[i] * residual[i - offset] for i in range(offset, len(values)))
        error = math.sqrt(max(0., variance) / len(samples) ** 2)
        if _finite(error) is not None:
            result.update(standardError=error, ciLow=_finite(mean - 1.96 * error),
                          ciHigh=_finite(mean + 1.96 * error))
    except (OverflowError, ValueError):
        pass
    return result


def _wilson(successes, observations):
    proportion, z = successes / observations, 1.96
    denominator = 1. + z * z / observations
    midpoint = (proportion + z * z / (2. * observations)) / denominator
    radius = z * math.sqrt(proportion * (1. - proportion) / observations
                          + z * z / (4. * observations ** 2)) / denominator
    return dict(low=max(0., midpoint - radius), high=min(1., midpoint + radius),
                level=.95, method='Wilson',
                assumptions='假设各非重叠区块为独立、成功概率相同的二项试验；市场时变与跨块依赖未校准。')


def evaluate_strategy(group, horizon=10, window=120, risk_budget=.1, min_active_blocks=20):
    """Return JSON-safe, read-only activity and historical success diagnostics.

    ``status`` concerns trading activity. ``evidenceState`` concerns a HAC
    interval for recent rolling horizon net returns. Neither is a calibrated
    prediction of future success. Calendar adjacency is only the supplied curve
    order, since this interface receives no independent exchange calendar.
    """
    valid_parameters = (type(horizon) is int and horizon > 0
                        and type(window) is int and window > 0
                        and type(min_active_blocks) is int and min_active_blocks > 0
                        and _finite(risk_budget) is not None and 0. < risk_budget < 1.)
    safe_horizon = horizon if type(horizon) is int and horizon > 0 else 10
    safe_window = window if type(window) is int and window > 0 else 120
    safe_minimum = min_active_blocks if type(min_active_blocks) is int and min_active_blocks > 0 else 20
    result = dict(schemaVersion=SCHEMA_VERSION, status='insufficient_data', evidenceState='insufficient',
                  capital=None, observations=0, activeDays=0, recentActiveDays=0,
                  exposureRatio=None, currentExposure=None, paused=False, reasons=[],
                  marketCalendarVerified=False, calendarBasis='按报告曲线交易日及原顺序计算；未独立验证完整市场交易日历。',
                  futureSuccessProbability=None,
                  historicalSuccess=dict(horizon=safe_horizon,
                      definition='非重叠持有期内扣费净收益大于0，且含期初净值锚的路径最大回撤不超过风险预算；仅计有持仓或交易区块。',
                      nonOverlappingBlocks=0, activeBlocks=0, cashOnlyBlocks=0, invalidBlocks=0,
                      successes=0, minActiveBlocks=safe_minimum, frequency=None,
                      observedFrequency=None, descriptiveOnly=True, minimumSampleMet=False, interval=None,
                      incompleteTailPeriods=0),
                  recentReturnEvidence={**_hac([], safe_horizon - 1), 'horizon': safe_horizon,
                      'window': safe_window,
                      'definition': '按原曲线位置滚动的持有期扣费净收益；全现金窗及任何净值缺口窗不计入有效样本，日期位置保留。'})

    def reason(message):
        if message not in result['reasons']:
            result['reasons'].append(message)

    if not valid_parameters:
        reason('评价参数无效，未计算收益或历史频率。')
        return result
    if not isinstance(group, dict):
        reason('缺少策略模拟结果。')
        return result
    metrics = group.get('metrics') if isinstance(group.get('metrics'), dict) else {}
    capital = _finite(metrics.get('initialCapital'))
    if capital is None or capital <= 0:
        reason('缺少有效初始资金，无法保留首日成本并核对净值。')
        return result
    result['capital'] = capital
    curve = group.get('curve') if isinstance(group.get('curve'), list) else []
    result['observations'] = len(curve)
    recovery = group.get('riskRecovery') if isinstance(group.get('riskRecovery'), dict) else {}
    result['paused'] = (group.get('requiresReview') is True or metrics.get('riskBudgetBreached') is True
                        or metrics.get('recoveryStatus') == 'requires_review'
                        or recovery.get('status') == 'requires_review')
    if result['paused']:
        reason('风险预算已触及或风控要求复核，策略处于风险暂停状态；统计证据不自动解除暂停。')
    if not curve:
        reason('缺少逐日净值曲线。')
        return result

    complete = True
    if group.get('ledgerComplete') is not True:
        reason('账本完整性未明确确认，不能核验策略净收益。')
        complete = False
    if metrics.get('valuationComplete') is not True:
        reason('估值完整性未明确确认，不能将缺失价格当作零收益。')
        complete = False
    if group.get('status') not in (None, 'ok'):
        reason('原策略报告尚非完整可用状态。')
        complete = False

    points, days, ordered = [], [], True
    for original in curve:
        point = original if isinstance(original, dict) else {}
        day = _date(point.get('date'))
        if day is None or days and days[-1] is not None and day <= days[-1]:
            ordered = complete = False
        days.append(day)
        nav, cash, holding, exposure = (_finite(point.get(key))
                                       for key in ('nav', 'cash', 'holdingsValue', 'exposure'))
        valid_nav = nav is not None and nav >= 0.
        valid_point = (valid_nav and cash is not None and cash >= -1e-6
                       and holding is not None and holding >= -1e-6
                       and exposure is not None and exposure >= -1e-8)
        if not valid_point:
            reason('曲线存在缺失或无效净值、现金、持仓估值或仓位；未填充也未压缩缺口。')
            complete = False
        elif not _same(nav, cash + holding) or nav > 0 and not _same(exposure, holding / nav):
            reason('曲线净值、现金、持仓估值及仓位恒等式核对不一致。')
            complete = False
        points.append(dict(date=day, nav=nav if valid_nav else None, cash=cash,
                           exposure=exposure, valid=valid_point))
    if not ordered:
        reason('曲线日期缺失、重复或乱序；未自动排序或合并，不能形成连续收益证据。')
    if ordered:
        high_water, breached = capital, False
        for point in points:
            if point['nav'] is not None:
                high_water = max(high_water, point['nav'])
                breached = breached or 1. - point['nav'] / high_water >= risk_budget - 1e-12
        result['observedRiskBudgetBreached'] = breached
        if breached:
            result['paused'] = True
            reason('曲线已观测到触及风险预算的回撤，需复核；未假定止损能够保证预算上限。')

    ledger = group.get('ledger')
    if not isinstance(ledger, list):
        reason('缺少可核对的逐笔账本。')
        ledger, complete = [], False
    trade_dates, daily_cash, holdings, running_cash = set(), {}, {}, capital
    previous_day, fee_sum = None, 0.
    known_days = set(days) - {None}
    for original in ledger:
        trade = original if isinstance(original, dict) else {}
        day, side, code = _date(trade.get('date')), trade.get('side'), trade.get('code')
        units, price, notional, fee, after = (_finite(trade.get(key)) for key in
                                            ('units', 'price', 'notional', 'fee', 'cashAfter'))
        valid = (day in known_days and (previous_day is None or day >= previous_day)
                 and side in ('buy', 'sell') and isinstance(code, str) and bool(code)
                 and all(value is not None for value in (units, price, notional, fee, after))
                 and units > 0 and price > 0 and notional >= 0 and fee >= 0)
        if not valid:
            reason('逐笔账本字段或日期不完整，无法核对资金流。')
            complete = False
            continue
        previous_day = day
        trade_dates.add(day)
        fee_sum += fee
        running_cash += (-notional - fee) if side == 'buy' else (notional - fee)
        holdings[code] = holdings.get(code, 0.) + (units if side == 'buy' else -units)
        if (not _same(units * price, notional) or not _same(running_cash, after)
                or running_cash < -1e-6 or holdings[code] < -1e-6):
            reason('逐笔账本成交金额、现金或持仓数量核对不一致。')
            complete = False
        daily_cash[day] = running_cash
    if ordered:
        expected_cash = capital
        for point in points:
            expected_cash = daily_cash.get(point['date'], expected_cash)
            if point['cash'] is None or not _same(expected_cash, point['cash']):
                reason('账本现金与逐日曲线现金核对不一致。')
                complete = False
                break
    recorded_fees = _finite(metrics.get('totalFees'))
    if recorded_fees is not None and not _same(recorded_fees, fee_sum):
        reason('账本费用与策略汇总费用核对不一致。')
        complete = False

    active = []
    for index, point in enumerate(points):
        previous_exposure = points[index - 1]['exposure'] if index else 0.
        active.append(bool((point['exposure'] is not None and point['exposure'] > 1e-10)
                           or (previous_exposure is not None and previous_exposure > 1e-10)
                           or point['date'] in trade_dates))
    result['activeDays'] = sum(active)
    result['recentActiveDays'] = sum(active[-window:])
    result['currentExposure'] = points[-1]['exposure']
    if all(point['exposure'] is not None for point in points):
        result['exposureRatio'] = math.fsum(point['exposure'] for point in points) / len(points)

    history = result['historicalSuccess']
    history['nonOverlappingBlocks'] = len(points) // horizon
    history['incompleteTailPeriods'] = len(points) % horizon

    def path(start, end):
        anchor = capital if start == 0 else points[start - 1]['nav']
        values = [point['nav'] for point in points[start:end]]
        if not ordered or anchor is None or anchor <= 0 or any(value is None for value in values):
            return None
        high, drawdown = anchor, 0.
        for value in values:
            high = max(high, value)
            drawdown = max(drawdown, 1. - value / high)
        return values[-1] / anchor - 1., drawdown

    for start in range(0, len(points) - horizon + 1, horizon):
        values = path(start, start + horizon)
        if values is None:
            history['invalidBlocks'] += 1
        elif not any(active[start:start + horizon]):
            history['cashOnlyBlocks'] += 1
        else:
            history['activeBlocks'] += 1
            history['successes'] += int(values[0] > 0. and values[1] <= risk_budget + 1e-12)
    if history['activeBlocks']:
        history['observedFrequency'] = history['successes'] / history['activeBlocks']
    if history['invalidBlocks']:
        complete = False
        reason('部分固定历史区块缺少有效期初净值或连续价格，未跨越缺口重组样本。')
    if complete and history['activeBlocks'] >= min_active_blocks:
        history['frequency'] = history['observedFrequency']
        history['interval'] = _wilson(history['successes'], history['activeBlocks'])
        history['minimumSampleMet'] = True
    else:
        reason(f'历史有效有风险暴露区块为{history["activeBlocks"]}个；至少需{min_active_blocks}个且账本估值完整，才展示假设性历史频率区间。')

    horizon_returns = [None] * len(points)
    for end in range(horizon, len(points) + 1):
        start = end - horizon
        values = path(start, end)
        if values is not None and any(active[start:end]):
            horizon_returns[end - 1] = _finite(values[0])
    # Positive marked NAV cannot establish cost-net performance when its cash,
    # fills or valuation cannot be verified. Do not publish even a descriptive
    # positive interval that a downstream detail view could mistake for valid.
    evidence = _hac(horizon_returns[-window:] if complete else
                    [None] * min(window, len(points)), horizon - 1)
    evidence['verified'] = complete
    if not complete:
        reason('完整账本与估值核验未通过，未发布收益均值、标准误或置信区间。')
    result['recentReturnEvidence'].update(evidence)
    if complete and history['activeBlocks'] >= min_active_blocks and evidence['count'] >= 2 and evidence['standardError'] is not None:
        result['evidenceState'] = ('positive' if evidence['ciLow'] > 0 else
                                   'negative' if evidence['ciHigh'] < 0 else 'inconclusive')
    if complete:
        result['status'] = ('paused' if result['paused'] else 'cash_only' if not any(active)
                            else 'active' if any(active[-window:]) else 'inactive')
    if not any(active):
        reason('全程无风险暴露或成交，现金区块单列，不作为策略成功或收益精度样本。')
    elif not any(active[-window:]):
        reason('近期评价窗口无风险暴露或成交；历史活动不能证明当前策略活性。')
    reason('历史成功频率及其区间不等于经校准的未来成功概率；当前未来成功概率保留为空。')
    return result
