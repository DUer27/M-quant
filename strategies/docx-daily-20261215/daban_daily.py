"""打板 v2 日线研究版。仅采用文档的静态行情降级分支，不模拟盘中盘口或排板。

各新仓以收盘总资产的 20% 为目标，未满五只保留现金，不加仓。
涨幅按原价收盘及昨收计算，量比为当日成交量除以前五个有成交日均量。
收盘触发止损或回撤退出，下一交易日开盘由平台按真实交易约束尝试成交。
"""
from mquant_api import (StrategyAPIError, cancel_order, get_history, get_trades,
                        order_target, order_target_value)


def initialize(context):
    if context.run_config.universe.id != "all_a":
        raise ValueError("打板日线版需要逐日历史全 A 股成分")
    context.state.update(positions={}, buys=[])


def _eligible_change(security, bar):
    code = security.split(".")[-1]
    name = str(bar.get("name", ""))
    if (bar["tradestatus"] != "1" or bar["isST"] != "0" or bar["volume"] <= 0
            or code.startswith(("200", "900")) or "ST" in name or "B" in name
            or bar.get("limitStatus") == "unlimited"):
        return None
    price, previous = bar["close"], bar["preclose"]
    if price <= 0 or previous <= 0:
        return None
    # 保留文档降级分支的代码前缀和涨幅门槛，涨停价优先采用当日历史规则值。
    rate = (20 if code.startswith(("300", "301", "688", "689")) else
            30 if code.startswith(("8", "4")) else 10)
    limit = bar.get("limitUp") or 0
    if limit <= 0:
        limit = round(previous * (1 + rate / 100), 2)
    if not round(limit - 0.01, 2) <= price < limit:
        return None
    change = 100 * (price - previous) / previous
    if change + 1e-10 < rate * 0.8:
        return None
    return round(change, 2)


def _volume_ok(security, today, volume):
    # 仅对已通过价格筛选的少量证券请求历史。排除当日和停牌日。
    lower, upper = 5, None
    count = 6
    while count > lower:
        try:
            rows = get_history([security], ["volume", "tradestatus"], count)
        except StrategyAPIError as error:
            if error.code != "INSUFFICIENT_WARMUP":
                raise
            upper = count
        else:
            values = [r["volume"] for r in rows if r["datetime"][:10] < today
                      and r["tradestatus"] == "1" and r["volume"] > 0][-5:]
            if len(values) == 5:
                return volume * 10 >= sum(values)
            lower = count
        # 加倍扩窗；若已越过上市首日，则在已知上下界之间二分。
        count = (lower + upper) // 2 if upper else min(count * 2, 10000)
    return False


def _check_exits(context):
    held = context.portfolio.positions
    book = context.state["positions"]
    for security in set(book).difference(held):
        del book[security]
    new = set(held).difference(book)
    if new:
        # 只在新仓实际成交时读取一次交易清单，避免以信号日收盘价冒充成本。
        trades = get_trades()
        for security in new:
            fills = [r for r in trades if r["security"] == security and
                     r["date"] == context.session_date and r["side"] == "buy"]
            shares = sum(r["quantity"] for r in fills)
            if not shares or shares != held[security].total_amount:
                raise ValueError("无法从当日实际成交核对新仓 " + security)
            average = sum(r["price"] * r["quantity"] for r in fills) / shares
            book[security] = dict(entry=average, peak=held[security].price,
                                  shares=shares, exiting=False)
    for security, position in held.items():
        state = book[security]
        close = position.price
        if position.total_amount > state["shares"]:
            # 不加仓，送转新增的股份需同比例折算每股成本与过往峰值。
            scale = state["shares"] / position.total_amount
            state["entry"] *= scale
            state["peak"] *= scale
        state["shares"] = position.total_amount
        state["peak"] = max(state["peak"], close)
        if close <= state["entry"] * 0.95 + 1e-9 or close <= state["peak"] * 0.93 + 1e-9:
            state["exiting"] = True
        if state["exiting"]:
            # 未成交、部分成交的卖单保留退出意图，按实际持仓持续提交零目标。
            order_target(security, 0)


def handle_data(context, data):
    # 昨日买单只参与本日一次开盘，撤销包括拆单、部分成交在内的剩余委托。
    for order_id in context.state["buys"]:
        cancel_order(order_id)
    context.state["buys"] = []
    _check_exits(context)
    held = context.portfolio.positions
    slots = 5 - len(held)
    if slots <= 0:
        return
    candidates = []
    for security, bar in data.items():
        if security in held:
            continue
        change = _eligible_change(security, bar)
        if change is not None:
            candidates.append((-change, security))
    for _, security in sorted(candidates):
        if not _volume_ok(security, context.session_date, data[security]["volume"]):
            continue
        receipt = order_target_value(security, context.portfolio.total_value / 5)
        if receipt["status"] == "submitted":
            context.state["buys"].extend(receipt["order_ids"])
            slots -= 1
            if slots == 0:
                break
