"""MACD 动量日线版。历史全 A 收盘选股，下一交易日开盘由平台撮合。

使用原价日线，首次进入历史股票池时按最多 126 根收盘价初始化，
之后逐日更新。DIF 前一日不高于 DEA 且当日上穿算作金叉。
"""
from mquant_api import get_history, order_target_value


MIN_BARS = 26 + 9 + 2
WARMUP = 126
TOP_N = 50


def initialize(context):
    if context.run_config.universe.id != "all_a":
        raise ValueError("MACD 动量日线版须使用历史全 A 股池")
    context.state["ema"] = {}
    context.state["targets"] = set()


def _advance(previous, close):
    if previous is None:
        return close, close, 0.0
    fast, slow, dea = previous
    fast += (close - fast) * (2 / 13)
    slow += (close - slow) * (2 / 27)
    dea += (fast - slow - dea) * (2 / 10)
    return fast, slow, dea


def _warm(groups, data, ema):
    # get_history 含信号当日，最后一根留给当天的 _advance，防止重复计算。
    for count, names in groups.items():
        for start in range(0, len(names), 160):
            batch = names[start:start + 160]
            closes = {name: [] for name in batch}
            for row in get_history(batch, ["close"], count):
                closes[row["security"]].append(row["close"])
            for name, prices in closes.items():
                if len(prices) != count or prices[-1] != data[name]["close"]:
                    raise ValueError(f"{name} 的历史收盘价与当日行情不一致")
                state = None
                for price in prices[:-1]:
                    state = _advance(state, price)
                ema[name] = state


def _select(context, data):
    # 宿主每天仅发送当时可见的历史成分。离池后丢弃状态，再入池重新预热。
    ema = context.state["ema"]
    groups = {}
    for name, bar in data.items():
        count = min(bar["listedSessions"], WARMUP)
        if count >= MIN_BARS and bar["isST"] == "0" and name not in ema:
            groups.setdefault(count, []).append(name)
    _warm(groups, data, ema)
    ranked = []
    current = {}
    for name, bar in data.items():
        if name not in ema or bar["isST"] != "0":
            continue
        previous = ema[name]
        close = bar["close"]
        fast, slow, dea = current[name] = _advance(previous, close)
        dif = fast - slow
        if bar["tradestatus"] != "1" or previous[0] - previous[1] > previous[2]:
            continue
        # 以分比较，避免刚好上涨 1% 时受浮点误差影响。
        if dif > 0 and dif > dea and round(close * 100) * 100 >= round(bar["preclose"] * 100) * 101:
            ranked.append((-round(dif * 100, 1), bar["code"], name))
    context.state["ema"] = current
    return [name for _, _, name in sorted(ranked)[:TOP_N]]


def handle_data(context, data):
    selected = _select(context, data)
    held = set(context.portfolio.positions)
    # 目标清零同时撤回已经落选、尚未成交的旧买单。
    outgoing = sorted((held | context.state["targets"]).difference(selected))
    for start in range(0, len(outgoing), TOP_N):
        order_target_value(outgoing[start:start + TOP_N], 0)
    # 撮合先卖后买。上一期已提交清仓的持仓不占用今日选股名额。
    if selected:
        order_target_value(selected, context.portfolio.total_value * 0.02)
    context.state["targets"] = set(selected)
