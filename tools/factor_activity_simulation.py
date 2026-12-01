"""Independent long-only research portfolios using adjusted-price fractional units.

This is a daily-bar research matcher, not an A-share order simulator.  Every
selection uses the preceding market session's exposures.  An opening execution
may only consume the opening quote and conservative full-bar rejection gates;
it never uses that session's closing price to choose or size a profitable trade.
"""
from bisect import bisect_right
from math import isfinite, sqrt

import numpy as np
import pandas as pd


_DEFAULTS = dict(initialCapital=None, topN=10, commissionRate=.00025,
                 minCommission=5., sellTaxRate=.0005, slippageRate=.0005,
                 riskBudget=.1, riskReduceAt=.06, riskExitAt=.09, recoveryStep=.1)
_GROUPS = [('A', '固定因子 × 基础仓位', False, False),
           ('B', '动态因子 × 基础仓位', True, False),
           ('C', '固定因子 × 动态仓位', False, True),
           ('D', '动态因子 × 动态仓位', True, True)]
_LIMITATIONS = [
    '研究撮合使用复权价格及可分数复权单位；不代表真实股数，不验证100股整手、真实涨跌停、T+1、排队或实盘可成交性。',
    '零成交量、全天单价锁死、缺失价格及重复行情保守阻止成交；日线成交量和高低价仅作拒单门禁，不能证明开盘成交。',
    '手续费、卖出印花税和开盘滑点为显式候选假设；未模拟盘口、冲击成本、真实容量及公司行动现金流。',
    '10%最大回撤是设计预算而非保证；缺价、跳空及无法卖出可能穿透预算。减仓/退出阈值及恢复速度均待验证。',
    '首版候选：所有组达到减仓阈值时目标仓位至多50%，达到退出阈值时为0；C/D另以1−回撤/风险预算收缩仓位。',
    '风险在收盘后判断，最早下一交易日开盘执行；周中只下调目标。每周首个市场日收盘复核、下一市场日开盘执行恢复，每周至多recoveryStep。',
    '退出后恢复为待验证候选：实际清仓完成后的后续周复核，评估首开盘前已知成员构成的冻结池完整20日等权标准化收盘指数高于20日均值、选股信号有效时允许试探；上限为剩余风险预算比例。',
    '不重置历史净值高水位；达到风险预算后本次重放暂停恢复并标requires_review。缺少完整市场修复证据时维持现金，不伪称覆盖所有恢复情景。',
    '每周首个市场日收盘按有效分数选前N名，下一市场日开盘等权续持；评估起始日使用前日信号首次建仓，无固定最长持有期。无完整有效分数时转现金，不自动替补停牌股票。',
    '因子有效权重整体缩放仅影响排序，不被描述成减仓；全部权重为0时目标为现金。四组独立重放，比较为条件性拆解。',
    '历史时点股票池与幸存者偏差由上游数据范围决定；本模块不据此宣称全市场有效或相对基准超额收益。',
]


def _finite(value):
    try:
        if isinstance(value, (bool, np.bool_)):
            return None
        number = float(value)
        return number if isfinite(number) else None
    except (TypeError, ValueError):
        return None


def _positive(value):
    value = _finite(value)
    return value if value is not None and value > 0 else None


def _date(value):
    value = pd.Timestamp(value)
    if pd.isna(value):
        raise ValueError('Dates must be valid market-session dates')
    return value.strftime('%Y-%m-%d')


def _settings(config):
    raw = config.get('simulation', {})
    if not isinstance(raw, dict):
        raise ValueError('simulation must be an object')
    settings = {**_DEFAULTS, **raw}
    capital = settings['initialCapital']
    if capital is not None and _positive(capital) is None:
        raise ValueError('initialCapital must be a finite positive number or null')
    if capital is not None:
        settings['initialCapital'] = float(capital)
    top_n = settings['topN']
    if isinstance(top_n, bool) or not isinstance(top_n, (int, np.integer)) or top_n < 1:
        raise ValueError('topN must be a positive integer')
    for field in ('commissionRate', 'minCommission', 'sellTaxRate', 'slippageRate',
                  'riskBudget', 'riskReduceAt', 'riskExitAt', 'recoveryStep'):
        number = _finite(settings[field])
        if number is None or number < 0:
            raise ValueError(f'{field} must be finite and nonnegative')
        settings[field] = number
    if settings['minCommission'] > 1e12:
        raise ValueError('minCommission is outside the supported range')
    if any(settings[f] >= 1 for f in ('commissionRate', 'sellTaxRate', 'slippageRate')):
        raise ValueError('Trading rates must be less than one')
    if not 0 < settings['riskReduceAt'] < settings['riskExitAt'] <= settings['riskBudget'] <= 1:
        raise ValueError('Risk thresholds must satisfy 0 < reduce < exit <= budget <= 1')
    if settings['recoveryStep'] > 1:
        raise ValueError('recoveryStep must be at most one')
    return settings


def _weights(value):
    result = {}
    for factor, weight in value.items():
        number = _finite(weight)
        if number is None or number < 0:
            raise ValueError('Factor weights must be finite nonnegative numbers')
        result[str(factor)] = number
    return result


def _empty_metrics(capital):
    return dict(initialCapital=capital, finalNav=None, totalReturn=None,
                maxDrawdown=None, totalFees=None, turnover=None, cashRatio=None,
                downsideRisk=None, riskBudgetBreached=None, missingValuationDays=0,
                maxHoldingDays=None, slippageCost=None, totalCosts=None)


def _trade_gate(bar):
    if bar is None:
        return 'missing_bar'
    if bar.get('_duplicate'):
        return 'duplicate_bar'
    if _positive(bar.get('open')) is None:
        return 'missing_open'
    volume = _finite(bar.get('volume'))
    if volume is None:
        return 'missing_volume'
    if volume <= 0:
        return 'zero_volume'
    high, low = _positive(bar.get('high')), _positive(bar.get('low'))
    if high is None or low is None:
        return 'missing_range'
    if high < low or not low <= bar['open'] <= high:
        return 'invalid_bar'
    if abs(high - low) <= max(abs(high), 1.) * 1e-12:
        return 'locked_bar'
    return None


def run_comparisons(frame, exposures, weights_by_date, base_weights, config,
                    calendar, evaluation_start):
    """Replay four independent portfolios and return only JSON-safe values.

    Exposures are already directed/standardized; weights must be nonnegative.
    A/B use the same common risk guard. C/D add a candidate proportional
    drawdown cap. Every group has its own cash, positions, high water mark,
    orders and execution failures; no realized holdings are copied.
    """
    settings = _settings(config)
    capital = settings['initialCapital']
    result = dict(status='ok', mode='adjusted_unit_research',
                  strictExecutionValidated=False, limitations=list(_LIMITATIONS),
                  riskBudget=settings['riskBudget'], candidateRules=True, requiresReview=False, groups=[])
    if capital is None:
        result['status'] = 'needs_capital'
        for group_id, name, _, _ in _GROUPS:
            result['groups'].append(dict(id=group_id, name=name, status='needs_capital',
                                        metrics=_empty_metrics(None), curve=[], ledger=[],
                                        blockedOrders=[], decisions=[], valuationIssues=[]))
        return result

    base = _weights(base_weights)
    dated_weights = sorted((_date(day), _weights(value)) for day, value in weights_by_date.items())
    weight_dates = [day for day, _ in dated_weights]
    sessions = sorted(set(_date(day) for day in calendar))
    start = _date(evaluation_start)
    as_of = _date(config['asOf']) if config.get('asOf') is not None else None
    bars, data_issues = {}, []
    required = {'date', 'code', 'open', 'close', 'high', 'low', 'volume'}
    if not required.issubset(frame.columns):
        raise ValueError('frame is missing required daily-bar columns')
    for raw in frame.to_dict('records'):
        key = (_date(raw['date']), str(raw['code']))
        if as_of is not None and key[0] > as_of:
            continue
        bar = {field: _finite(raw.get(field)) for field in ('open', 'close', 'high', 'low', 'volume', 'amount')}
        if key in bars:
            bars[key] = {'_duplicate': True}
            data_issues.append(dict(date=key[0], code=key[1], reason='duplicate_bar'))
        else:
            bars[key] = bar
    max_date = max((key[0] for key in bars), default='')
    evaluation_dates = [day for day in sessions if start <= day <= max_date]
    positions_in_calendar = {day: i for i, day in enumerate(sessions)}
    result.update(evaluationStart=start, evaluationEnd=evaluation_dates[-1] if evaluation_dates else None,
                  dataIssues=data_issues)
    if not evaluation_dates:
        result['status'] = 'insufficient_data'
        for group_id, name, _, _ in _GROUPS:
            result['groups'].append(dict(id=group_id, name=name, status='insufficient_data',
                                        metrics=_empty_metrics(capital), curve=[], ledger=[],
                                        blockedOrders=[], decisions=[], valuationIssues=[]))
        return result

    # Normalize once; there is no historical simulation nested inside this replay.
    scores = {}
    for factor, values in exposures.items():
        scores[str(factor)] = {
            _date(day): {str(code): _finite(value) for code, value in row.items()}
            for day, row in values.iterrows()
        }

    def rank(signal_date, dynamic):
        weights = base
        if dynamic:
            index = bisect_right(weight_dates, signal_date) - 1
            # No retrospective default from the first future dated configuration.
            weights = dated_weights[index][1] if index >= 0 else {}
        active = {factor: weight for factor, weight in weights.items() if weight > 0}
        if not active:
            return [], weights, 'no_active_weights'
        rows = [scores.get(factor, {}).get(signal_date, {}) for factor in active]
        if any(not row for row in rows):
            return [], weights, 'missing_signal'
        universe = set(rows[0])
        for row in rows[1:]:
            universe.intersection_update(row)
        ranked = []
        for code in universe:
            if all(row.get(code) is not None for row in rows):
                score = sum(weight * row[code] for weight, row in zip(active.values(), rows))
                if isfinite(score):
                    ranked.append((code, score))
        ranked.sort(key=lambda pair: (-pair[1], pair[0]))
        return [code for code, _ in ranked[:settings['topN']]], weights, 'weekly_review' if ranked else 'missing_signal'

    # The recovery indicator is independent of portfolio NAV. A cash portfolio
    # cannot repair its own drawdown without taking risk, so a predeclared market
    # repair gate and the remaining budget bound the candidate probing policy.
    # Require every tracked member on every one of the 20 actual market sessions;
    # do not bridge missing marks by averaging only the surviving observations.
    # Freeze only members already observed before the evaluation's first open.
    # A later listing (including a row beyond asOf) must not rewrite prior repair
    # availability. New members require a separately configured research run.
    market_codes = sorted({code for observed_day, code in bars if observed_day < start})
    anchors, market_history, market_evidence = None, [], {}
    for day in sessions:
        if day > max_date:
            break
        prices = {code: _positive(bars.get((day, code), {}).get('close')) for code in market_codes}
        complete = bool(prices) and all(price is not None for price in prices.values())
        if complete and anchors is None:
            anchors = prices.copy()
        value = _finite(sum(prices[code] / anchors[code] / len(prices) * 100. for code in prices)) if complete else None
        market_history.append(value)
        window = market_history[-20:]
        available = len(window) == 20 and all(item is not None for item in window)
        mean = sum(item / 20. for item in window) if available else None
        market_evidence[day] = dict(date=day, index=value, mean20=mean,
                                    completePeriods=sum(item is not None for item in window),
                                    repaired=bool(available and value > mean + abs(mean) * 1e-12),
                                    status='available' if available else 'insufficient_market_data')

    for group_id, name, dynamic_factors, dynamic_position in _GROUPS:
        group = dict(id=group_id, name=name, status='ok', metrics={}, curve=[], ledger=[],
                     blockedOrders=[], decisions=[], valuationIssues=[])
        cash, holdings, opened, pending = capital, {}, {}, {}
        high_water, previous_drawdown, target_exposure = capital, 0., 0.
        selected, current_weights, pending_rebalance = [], {}, None
        missing_days, max_duration, max_dd, total_fees, slippage_cost = 0, 0, 0., 0., 0.
        total_notional, valid_navs, cash_ratios, daily_returns = 0., [], [], []
        previous_nav = capital
        risk_breached = False
        risk_actions = 0
        exit_latched_at, probing, budget_paused = None, False, False
        exit_pending, exit_completed_at, exit_signal_date = False, None, None
        last_repair_evidence = None

        def block(day, code, side, reason, signal_date, requested_units=None):
            group['blockedOrders'].append(dict(date=day, code=code, side=side, reason=reason,
                                               signalDate=signal_date, requestedUnits=requested_units))

        for day in evaluation_dates:
            index = positions_in_calendar[day]
            signal_date = sessions[index - 1] if index else None
            # The engine freezes weights after the first market close of the
            # ISO week. Execute that review on the NEXT session's open.
            signal_is_week_start = signal_date is not None and (
                index == 1 or tuple(pd.Timestamp(signal_date).isocalendar()[:2]) !=
                tuple(pd.Timestamp(sessions[index - 2]).isocalendar()[:2]))
            weekly = day == evaluation_dates[0] or signal_is_week_start
            # A missing mark never becomes a zero-loss/risk observation.
            dd = previous_drawdown
            old_target = target_exposure
            reason = None
            if weekly:
                selected, current_weights, reason = rank(signal_date, dynamic_factors) if signal_date else ([], {}, 'missing_signal')
                last_repair_evidence = market_evidence.get(signal_date)
            new_exit = dd is not None and dd >= settings['riskExitAt'] - 1e-12 and exit_latched_at is None
            if new_exit:
                exit_latched_at = day
                exit_pending, probing = True, False
                exit_signal_date = signal_date
            if dd is not None and dd >= settings['riskBudget'] - 1e-12:
                budget_paused, probing = True, False
            if exit_latched_at is not None:
                if weekly:
                    completed_previous_week = exit_completed_at is not None and (
                        tuple(pd.Timestamp(exit_completed_at).isocalendar()[:2]) <
                        tuple(pd.Timestamp(day).isocalendar()[:2]))
                    probing = bool(not exit_pending and completed_previous_week and not budget_paused and selected and dd is not None and
                                   last_repair_evidence and last_repair_evidence['repaired'])
                desired_cap = max(0., (settings['riskBudget'] - dd) / settings['riskBudget']) if probing and dd is not None else 0.
                if budget_paused:
                    desired_cap = 0.
            else:
                desired_cap = (.5 if dd >= settings['riskReduceAt'] else 1.) if dd is not None else target_exposure
            if dynamic_position and dd is not None:
                desired_cap = min(desired_cap, max(0., 1. - dd / settings['riskBudget']))
            if weekly:
                desired_cap = desired_cap if selected else 0.
                if day == evaluation_dates[0]:
                    target_exposure = desired_cap
                elif desired_cap < target_exposure:
                    target_exposure = desired_cap
                else:
                    target_exposure = min(desired_cap, target_exposure + settings['recoveryStep'])
                if target_exposure > old_target and day != evaluation_dates[0]:
                    reason = 'weekly_recovery_probe' if exit_latched_at is not None else 'weekly_recovery'
            elif desired_cap < target_exposure - 1e-12:
                target_exposure = desired_cap
                reason = 'risk_exit' if target_exposure == 0. else 'risk_reduce'
            if exit_latched_at is not None and target_exposure <= 1e-12 and holdings:
                if not exit_pending:
                    exit_signal_date = signal_date
                exit_pending, probing = True, False
                reason = 'risk_exit' if new_exit else 'risk_exit_pending'
            if reason is not None:
                if target_exposure < old_target - 1e-12:
                    reason = 'risk_exit' if target_exposure == 0. and selected else 'risk_reduce' if selected else reason
                    risk_actions += 1
                group['decisions'].append(dict(date=day, signalDate=signal_date, reason=reason,
                                                previousDrawdown=dd, beforeExposure=old_target,
                                                targetExposure=target_exposure, selected=list(selected),
                                                factorWeights=dict(current_weights),
                                                marketRepair=dict(last_repair_evidence) if last_repair_evidence else None))
                pending_rebalance = dict(weekly=weekly, reason=reason,
                                         signalDate=exit_signal_date if exit_pending else signal_date)
            if pending_rebalance is not None:
                intent = pending_rebalance
                open_values = {code: _positive(bars.get((day, code), {}).get('open')) for code in holdings}
                missing_open = [code for code, price in open_values.items() if price is None]
                if target_exposure <= 1e-12:
                    # Liquidation does not require a total opening NAV. Each
                    # priced holding may be sold independently; an unpriced
                    # member keeps its own zero-unit intent until executable.
                    pending = {code: dict(units=0., signalDate=intent['signalDate'], reason=intent['reason'])
                               for code in holdings}
                    pending_rebalance = None
                elif missing_open:
                    # Do not invent a NAV from carried prices to fund a rebalance.
                    pending = {code: order for code, order in pending.items()
                               if order['units'] <= holdings.get(code, 0.)}
                    for code in missing_open:
                        block(day, code, 'sell', 'missing_open', intent['signalDate'])
                else:
                    holding_open_value = sum(holdings[code] * price for code, price in open_values.items())
                    open_nav = cash + holding_open_value
                    if intent['weekly']:
                        goals = {code: 0. for code in holdings}
                        for code in selected:
                            price = _positive(bars.get((day, code), {}).get('open'))
                            # Only a sizing fallback, never an equity valuation or a fill.
                            if price is None and intent['signalDate']:
                                price = _positive(bars.get((intent['signalDate'], code), {}).get('close'))
                            goal = open_nav * target_exposure / len(selected) / price if price else 0.
                            if not isfinite(goal):
                                block(day, code, 'buy', 'invalid_order_size', intent['signalDate'])
                                goal = 0.
                            goals[code] = goal
                            if price is None and target_exposure > 0:
                                block(day, code, 'buy', _trade_gate(bars.get((day, code))) or 'missing_open', intent['signalDate'])
                    else:
                        scale = min(1., open_nav * target_exposure / holding_open_value) if holding_open_value else 0.
                        goals = {code: units * scale for code, units in holdings.items()}
                    pending = {code: dict(units=units, signalDate=intent['signalDate'], reason=intent['reason'])
                               for code, units in goals.items()}
                    pending_rebalance = None

            # Sell before buying; rejected sells do not manufacture available cash.
            orders = sorted(pending.items(), key=lambda item: (item[1]['units'] >= holdings.get(item[0], 0.), item[0]))
            for code, order in orders:
                current = holdings.get(code, 0.)
                difference = order['units'] - current
                if abs(difference) <= max(current, order['units'], 1.) * 1e-10:
                    pending.pop(code, None)
                    continue
                side = 'buy' if difference > 0 else 'sell'
                bar = bars.get((day, code))
                gate = _trade_gate(bar)
                if gate:
                    block(day, code, side, gate, order['signalDate'], abs(difference))
                    continue
                raw_price = bar['open']
                price = raw_price * (1. + settings['slippageRate'] * (1. if side == 'buy' else -1.))
                if not isfinite(price):
                    block(day, code, side, 'invalid_execution_price', order['signalDate'])
                    continue
                units = abs(difference)
                if side == 'buy':
                    # Risk recovery cannot be smuggled in through an old pending buy.
                    open_marks = {held: _positive(bars.get((day, held), {}).get('open')) for held in holdings}
                    if any(value is None for value in open_marks.values()):
                        block(day, code, side, 'incomplete_open_valuation', order['signalDate'], units)
                        continue
                    value_now = sum(holdings[held] * mark for held, mark in open_marks.items())
                    risk_room = max(0., (cash + value_now) * target_exposure - value_now)
                    available = min(cash / (1. + settings['commissionRate']), cash - settings['minCommission'])
                    affordable = max(0., available) / price
                    units = min(units, affordable, risk_room / raw_price)
                    if units <= 1e-12:
                        block(day, code, side, 'insufficient_cash' if affordable <= 1e-12 else 'target_exposure_cap',
                              order['signalDate'], abs(difference))
                        continue
                notional = units * price
                commission = max(settings['minCommission'], notional * settings['commissionRate'])
                tax = notional * settings['sellTaxRate'] if side == 'sell' else 0.
                fee = commission + tax
                next_cash = cash - notional - fee if side == 'buy' else cash + notional - fee
                if not all(isfinite(value) for value in (units, notional, fee, next_cash)):
                    block(day, code, side, 'invalid_order_size', order['signalDate'])
                    continue
                if next_cash < -1e-8:
                    block(day, code, side, 'insufficient_cash', order['signalDate'], units)
                    continue
                cash = max(0., next_cash)
                if side == 'buy':
                    if current <= 1e-12:
                        opened[code] = index
                    holdings[code] = current + units
                else:
                    holdings[code] = max(0., current - units)
                    if holdings[code] <= 1e-10:
                        max_duration = max(max_duration, index - opened.pop(code, index) + 1)
                        holdings.pop(code, None)
                total_fees += fee
                slippage = units * abs(price - raw_price)
                slippage_cost += slippage
                total_notional += notional
                group['ledger'].append(dict(date=day, code=code, side=side, units=units,
                                             price=price, notional=notional, fee=fee,
                                             commission=commission, sellTax=tax, slippageCost=slippage,
                                             reason=order['reason'], signalDate=order['signalDate'],
                                             cashAfter=cash))
                if abs(order['units'] - holdings.get(code, 0.)) <= max(order['units'], 1.) * 1e-10:
                    pending.pop(code, None)

            if exit_pending and not holdings:
                exit_pending, exit_completed_at = False, day

            close_values, missing = {}, []
            for code, units in holdings.items():
                max_duration = max(max_duration, index - opened[code] + 1)
                bar = bars.get((day, code), {})
                close = _positive(bar.get('close'))
                value = _finite(units * close) if close is not None else None
                if value is None:
                    missing.append(code)
                    group['valuationIssues'].append(dict(date=day, code=code,
                                                         reason='missing_held_close' if close is None else 'invalid_held_value'))
                else:
                    close_values[code] = value
            if not missing and not isfinite(cash + sum(close_values.values())):
                missing.append(None)
                group['valuationIssues'].append(dict(date=day, code=None, reason='invalid_total_valuation'))
            if missing:
                nav = holding_value = exposure = drawdown = None
                missing_days += 1
                previous_nav = previous_drawdown = None
            else:
                holding_value = sum(close_values.values())
                nav = cash + holding_value
                exposure = holding_value / nav if nav > 0 else 0.
                high_water = max(high_water, nav)
                drawdown = max(0., 1. - nav / high_water)
                max_dd = max(max_dd, drawdown)
                risk_breached = risk_breached or drawdown >= settings['riskBudget'] - 1e-12
                valid_navs.append(nav)
                if nav > 0:
                    cash_ratios.append(cash / nav)
                if previous_nav is not None and previous_nav > 0:
                    daily_returns.append(nav / previous_nav - 1.)
                previous_nav, previous_drawdown = nav, drawdown
            group['curve'].append(dict(date=day, nav=nav, cash=cash, holdingsValue=holding_value,
                                        exposure=exposure, drawdown=drawdown, targetExposure=target_exposure))

        final_nav = group['curve'][-1]['nav']
        complete = missing_days == 0
        downside = [min(0., value) for value in daily_returns]
        budget_paused = budget_paused or risk_breached
        recovery_status = ('requires_review' if budget_paused else 'probing' if probing else
                           'waiting_market_repair' if exit_latched_at is not None else 'not_triggered')
        group['requiresReview'] = budget_paused
        group['riskRecovery'] = dict(status=recovery_status, latchedAt=exit_latched_at,
                                     exitPending=exit_pending, exitCompletedAt=exit_completed_at,
                                     highWaterReset=False, lastMarketEvidence=last_repair_evidence,
                                     candidateRule='周度完整20日市场修复证据＋有效选股信号；仓位≤剩余风险预算比例；达到预算暂停恢复')
        result['requiresReview'] = result['requiresReview'] or budget_paused
        group['metrics'] = dict(initialCapital=capital, finalNav=final_nav,
                                totalReturn=_finite(final_nav / capital - 1.) if complete and final_nav is not None else None,
                                maxDrawdown=max_dd if complete else None,
                                totalFees=total_fees, slippageCost=slippage_cost,
                                totalCosts=total_fees + slippage_cost,
                                turnover=_finite(total_notional / sum(value / len(valid_navs) for value in valid_navs)) if complete and valid_navs else None,
                                turnoverDefinition='双向成交金额 / 日均净值（未年化）',
                                cashRatio=float(np.mean(cash_ratios)) if complete and cash_ratios else None,
                                downsideRisk=sqrt(float(np.mean(np.square(downside))) * 252.) if complete and len(downside) >= 2 else None,
                                riskBudgetBreached=risk_breached if complete or risk_breached else None,
                                recoveryStatus=recovery_status,
                                riskActions=risk_actions, blockedOrderCount=len(group['blockedOrders']),
                                missingValuationDays=missing_days, valuationComplete=complete,
                                maxHoldingDays=max_duration)
        group['ledgerComplete'] = True
        group['finalPositions'] = [dict(code=code, units=units,
                                       price=_positive(bars.get((evaluation_dates[-1], code), {}).get('close')))
                                  for code, units in sorted(holdings.items())]
        if missing_days:
            group['status'] = result['status'] = 'incomplete_data'
        result['groups'].append(group)
    return result
