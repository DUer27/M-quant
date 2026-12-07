"""Fixed, daily A-share rules evaluated on matched, non-overlapping holdout periods."""
from __future__ import annotations

import hashlib
import io
import json
import math
import sys
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd

from market_data_refresh import CHINA, expected_trade_date
from research_market_data import checked_dates


LIMITS = {
    "holdDays": (2, 20), "lookback": (5, 60), "maxPositions": (2, 20),
    "volumeRatio": (1, 5), "moveThreshold": (.005, .3),
    "feeRate": (0, .02), "slippage": (0, .02),
}
TEMPLATES = {"volume_breakout", "pullback_breakout", "reversal", "low_volatility"}
LIMITATIONS = [
    "股票范围来自本次发布的静态股票池，历史结果可能含存续与选池偏差。",
    "使用本次快照的回溯前复权日线，无法复原每个历史时点当时可取得的复权版本。",
    "净值按各段等权、可分割资金计算，未验证整手、涨跌停排队、停牌复牌或真实成交。",
    "最大回撤仅在可评价批次的期末净值上计算，持仓期间的实际回撤可能更大。",
    "验证批次的持有期互不重叠，收益仍可能受到同一市场环境影响。循环移动块区间保留短程依赖，无法覆盖所有长期依赖或结构变化。",
]
BASELINE = "同一信号日可评价股票等权，下一市场日开盘买入、同一到期日收盘卖出，扣相同双边成本。"
METHOD = "按时间前70%作开发诊断，隔离一个持有期后进行不重叠留出验证。按股票代码排序限仓，信号为空时持有现金。"
METRIC_KEYS = ("totalReturn", "benchmarkReturn", "excessReturn", "maxDrawdown", "winRate",
               "independentPeriods", "signalTrades", "fees", "excessMean")


class DataError(ValueError):
    pass


def validate_plan(plan):
    required = {"schema", "templateId", "idea", "title", "rules", "assumptions", *LIMITS}
    if not isinstance(plan, dict) or set(plan) != required:
        raise ValueError("研究计划的字段不完整或含未知字段。")
    if plan["schema"] != "investor-plan.v1" or plan["templateId"] not in TEMPLATES:
        raise ValueError("研究规则或计划版本无法识别。")
    if not all(isinstance(plan[k], str) and plan[k].strip() for k in ["idea", "title"]):
        raise ValueError("想法和研究名称必须是文本。")
    if (not isinstance(plan["assumptions"], list) or not all(isinstance(v, str) for v in plan["assumptions"])
            or not isinstance(plan["rules"], list) or not all(isinstance(r, dict) and set(r) == {"label", "value"}
            and all(isinstance(v, str) for v in r.values()) for r in plan["rules"])):
        raise ValueError("规则说明格式有误。")
    for key, (low, high) in LIMITS.items():
        value = plan[key]
        if type(value) not in (float, int) or not math.isfinite(value) or not low <= value <= high:
            raise ValueError(f"参数 {key} 应介于 {low} 和 {high} 之间。")
        if key in ("holdDays", "lookback", "maxPositions") and type(value) is not int:
            raise ValueError(f"参数 {key} 必须为整数。")


def confined_file(root, path):
    resolved = (root / path).resolve()
    if not resolved.is_relative_to(root / "outputs") or not resolved.is_file():
        raise DataError("项目 outputs 内没有可读取的已发布文件，或路径超出允许范围。")
    return resolved


def initial_preflight():
    data = dict(startDate=None, endDate=None, expectedDate=None, ageTradingDays=None, sourceLabel=None,
                adjustment=None, poolName=None, requestedAssets=None, eligibleAssets=None,
                excluded=[], eligible=[], gaps=[], dataHash=None)
    return dict(status="ready", data=data, checks=[], limitations=list(LIMITATIONS), repairActions=[])


def check(result, key, label, state, detail):
    result["checks"].append(dict(id=key, label=label, state=state, detail=detail))


def read_publication(root):
    live = Path("outputs/live-market-data")
    status = json.loads(confined_file(root, live / "status.json").read_bytes())
    meta = status.get("last_success")
    if not isinstance(meta, dict) or not isinstance(meta.get("snapshot"), str):
        raise DataError("没有已成功发布的日线快照。")
    if meta.get("volume_unit") != "hands" or meta.get("adjust") != "qfq":
        raise DataError("发布记录的成交量单位或前复权口径不符合要求。")
    path = confined_file(root, meta["snapshot"])
    if path.name != "daily-qfq.csv" or not path.is_relative_to(root / live / "snapshots"):
        raise DataError("发布记录未指向已发布的前复权日线快照。")
    raw = path.read_bytes()
    if raw.lstrip(b'\xef\xbb\xbf').startswith(b'version https://git-lfs.github.com/spec/'):
        raise DataError("快照仍为 Git LFS 指针，缺少行情文件。")
    calendar = checked_dates(json.loads(confined_file(root, live / "calendar.json").read_bytes()))
    if not calendar:
        raise DataError("本地交易日历缺失或来源与日期格式无效。")
    # Bind the exact bytes used for calculation and the publication/calendar facts used for interpretation.
    evidence = {key: meta.get(key) for key in ("run_id", "data_date", "adjust", "volume_unit", "rows",
                                                "stocks", "pool_hash", "pool_version", "pool_id", "source_counts")}
    evidence.update(path=str(path.relative_to(root)), dates=calendar)
    digest = hashlib.sha256(raw)
    digest.update(json.dumps(evidence, sort_keys=True, separators=(",", ":")).encode())
    frame = pd.read_csv(io.BytesIO(raw), dtype=str, keep_default_na=False, encoding="utf-8-sig")
    same_release = bool(meta.get("run_id")) and status.get("run_id") == meta["run_id"]
    if same_release and "stock_details" in status:
        release_codes = [row["code"] for row in status["stock_details"]]
        if len(set(release_codes)) != len(release_codes) or set(release_codes) != set(frame["code"]):
            raise DataError("快照证券代码与本次发布的股票名单不一致。")
    return frame, meta, calendar, digest.hexdigest(), status.get("label") if same_release else None


def validate_bars(frame, meta, calendar):
    fields = {"date", "code", "name", "security", "source", "adjust", "open", "high", "low", "close", "volume"}
    if frame.empty or not fields.issubset(frame.columns):
        raise DataError("快照缺少证券、来源或必要的量价字段。")
    if (not frame.code.str.fullmatch(r"(?:60[0135]|688|689|00[0123]|30[01])[0-9]{3}").all()
            or not (frame.security == frame.code + np.where(frame.code.str.startswith("6"), ".XSHG", ".XSHE")).all()
            or not frame.name.str.strip().ne("").all()):
        raise DataError("证券代码、交易所或名称无法核对。")
    membership = "\n".join(sorted(frame.code.unique()))
    if hashlib.sha256(membership.encode()).hexdigest() != meta.get("pool_hash"):
        raise DataError("快照证券名单与已发布的股票池指纹不一致或缺少发布指纹。")
    if not frame.adjust.eq("qfq").all() or ("volume_unit" in frame and not frame.volume_unit.eq("hands").all()):
        raise DataError("快照内的复权方式或成交量单位不一致。")
    if (not frame.source.isin(["sina.daily.qfq", "eastmoney.daily.qfq", "tencent.daily.qfq"]).all()
            or frame.groupby("code").source.nunique().gt(1).any()):
        raise DataError("日线来源无法核对，或同一证券混接了不同来源。")
    if frame.duplicated(["code", "date"]).any() or not frame.date.isin(calendar).all():
        raise DataError("日线日期重复或不在真实交易日历内。")
    if (frame.date.max() != meta.get("data_date") or len(frame) != meta.get("rows")
            or frame.code.nunique() != meta.get("stocks")
            or frame.groupby("code").source.first().value_counts().to_dict() != meta.get("source_counts")):
        raise DataError("快照行数、股票数、来源或截止日期与发布记录不一致。")
    prices = ["open", "high", "low", "close"]
    for key in [*prices, "volume"]:
        frame[key] = pd.to_numeric(frame[key], errors="raise")
    if (np.isinf(frame[[*prices, "volume"]].to_numpy()).any() or frame[prices].le(0).any().any()
            or frame.volume.lt(0).any() or frame.high.lt(frame[prices].max(axis=1)).any()
            or frame.low.gt(frame[prices].min(axis=1)).any()):
        raise DataError("报价非有限正数、最高最低价关系错误或成交量无效。")


def prepare(project_root, plan):
    validate_plan(plan)
    result = initial_preflight()
    data = result["data"]
    try:
        root = Path(project_root).resolve()
        frame, meta, calendar, fingerprint, label = read_publication(root)
        expected = expected_trade_date(calendar, datetime.now(CHINA), "16:30")
        validate_bars(frame, meta, calendar)
        fields = ["open", "high", "low", "close", "volume"]
        usable = frame[fields].notna().all(axis=1) & frame.volume.gt(0)
        if not usable.any() or frame.loc[usable, "date"].max() != meta["data_date"]:
            raise DataError("发布截止日缺少可用的完整报价。")
        start, end = frame.date.min(), frame.date.max()
        if end > expected:
            raise DataError("快照含尚未完成的交易日。")
        days = [d for d in calendar if start <= d <= end]
        split = int(len(days) * .7)
        sources = "、".join(sorted(frame.source.unique()))
        data.update(startDate=start, endDate=end, expectedDate=expected, ageTradingDays=calendar.index(expected)-calendar.index(end),
                    sourceLabel=sources, adjustment="前复权（qfq），成交量单位为手", poolName=label or "已发布日线股票池",
                    requestedAssets=meta["stocks"], dataHash=fingerprint, marketDays=len(days))
        check(result, "source", "发布快照", "pass", f"{sources}，{len(frame):,} 条日线，日期与复权口径已核对。")
        check(result, "freshness", "行情截止日", "warn" if data["ageTradingDays"] else "pass",
              f"截止 {end}，最近应完成日 {expected}，相距 {data['ageTradingDays']} 个交易日。")
        for code, bars in frame.sort_values("date").groupby("code"):
            stock = dict(code=code, name=str(bars.name.iloc[-1]))
            # Admission must be fixed before the holdout: short histories appearing later cannot earn admission.
            observed = bars.loc[usable.loc[bars.index], "date"]
            before = int(observed.isin(days[:split]).sum())
            required = min(252, split)
            if before < required:
                data["excluded"].append(stock | dict(reason=f"开发期仅有 {before} 根日线，所需 {required} 根。"))
                continue
            data["eligible"].append(stock)
            absent = sorted(set(days) - set(observed))
            if absent:
                data["gaps"].append(stock | dict(dates=absent, count=len(absent)))
        data["eligibleAssets"] = len(data["eligible"])
        check(result, "sample", "可用范围", "warn" if data["excluded"] else "pass",
              f"{data['requestedAssets']} 只中纳入 {data['eligibleAssets']} 只，排除 {len(data['excluded'])} 只。")
        if data["gaps"]:
            check(result, "gaps", "行情缺日", "warn",
                  f"{len(data['gaps'])} 只有日线缺口。信号当日只比较当时有完整历史的股票；持有期缺报价则跳过整批。")
        if len(days) < 252 or frame.loc[usable, "date"].nunique() < 252 or data["eligibleAssets"] < 5:
            raise DataError("可用样本不足，需至少 252 个有报价的市场交易日及 5 只有开发期历史的股票。")
        return result, frame.loc[usable], days
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RuntimeError) as exc:
        detail = str(exc) if isinstance(exc, DataError) else "无法验证发布快照、行情或真实交易日历。"
        check(result, "qualification", "数据资格", "fail", detail)
        result.update(status="blocked", repairActions=["在数据中心补齐股票的前复权日线和本地交易日历，重新发布合格快照后再预检。"])
        return result, None, []


def preflight(project_root, plan):
    return prepare(project_root, plan)[0]


def matrices(frame, days, assets, plan):
    codes = [asset["code"] for asset in assets]
    def panel(field):
        return frame.pivot(index="date", columns="code", values=field).reindex(index=days, columns=codes)
    close, opening, high, volume = (panel(k) for k in ("close", "open", "high", "volume"))
    length = plan["lookback"]
    previous_closes = close.shift(1).rolling(length)
    previous_volume = volume.shift(1).rolling(length).mean()
    template = plan["templateId"]
    history = length
    if template == "volume_breakout":
        signal = (close > high.shift(1).rolling(length).max()) & (volume >= previous_volume * plan["volumeRatio"])
    elif template == "pullback_breakout":
        history = length + 5
        contracted = volume.shift(1).rolling(5).mean() < volume.shift(6).rolling(length).mean() * .8
        pullback = close.shift(1) <= previous_closes.max() * (1 - plan["moveThreshold"])
        signal = contracted & pullback & (close > opening) & (volume >= previous_volume * plan["volumeRatio"])
    elif template == "reversal":
        history = length + 1
        signal = (close.shift(1) <= close.shift(length + 1) * (1 - plan["moveThreshold"])) & (close > opening)
    else:
        history = length + 1
        volatility = close.pct_change(fill_method=None).shift(1).rolling(length).std() * np.sqrt(252)
        signal = (volatility <= .25) & (close > previous_closes.mean())
    complete = volume.gt(0).rolling(history + 1).sum().eq(history + 1)
    return opening, close, volume, signal & complete, complete, history


def evaluate_batches(days, start, stop, panels, names, plan, keep_trades):
    opening, close, volume, signals, available, _ = panels
    periods, trades = [], []
    hold = plan["holdDays"]
    cost = plan["feeRate"] + plan["slippage"]
    for t in range(start, stop - hold, hold):
        entry, exit_day = t + 1, t + hold
        record = dict(signalDate=days[t], entryDate=days[entry], exitDate=days[exit_day])
        pool = available.columns[available.iloc[t]].tolist()
        selected = [code for code in pool if signals.iloc[t][code]][:plan["maxPositions"]]
        record.update(benchmarkAssets=len(pool), signalAssets=len(selected),
                      unavailableAtSignal=[code for code in names if code not in pool])
        # Freeze the signal-time comparison pool before looking at *any* subsequent quote.
        missing = volume.loc[days[entry]:days[exit_day], pool].isna().any()
        if not pool or missing.any():
            reason = ("信号日没有具备完整历史的股票。" if not pool else
                      "持有期日线缺失或无成交，无法核算同口径组合：" + "、".join(missing.index[missing]))
            periods.append(record | dict(state="skipped", netReturn=None, benchmarkReturn=None, reason=reason))
            continue
        entry_prices, exits = opening.iloc[entry][pool], close.iloc[exit_day][pool]
        gross = exits / entry_prices - 1
        net = (exits / entry_prices) * ((1 - cost) / (1 + cost)) - 1
        strategy_return = float(net[selected].mean()) if selected else 0.
        benchmark_return = float(net.mean())
        fee = float((gross[selected] - net[selected]).mean()) if selected else 0.
        periods.append(record | dict(state="evaluated", netReturn=strategy_return, benchmarkReturn=benchmark_return,
                                     excessReturn=strategy_return-benchmark_return, fees=fee))
        if keep_trades:
            for code in selected:
                trades.append(dict(code=code, name=names[code], signalDate=days[t], entryDate=days[entry],
                                   exitDate=days[exit_day], entryPrice=float(entry_prices[code]), exitPrice=float(exits[code]),
                                   weight=1/len(selected), grossReturn=float(gross[code]), netReturn=float(net[code])))
    return periods, trades


def block_length(n):
    return max(2, math.ceil(n ** (1 / 3))) if n >= 2 else None


def circular_block_ci(differences):
    n = len(differences)
    length = block_length(n)
    if length is None or np.allclose(differences, differences[0], atol=1e-14, rtol=1e-12):
        return [None, None]
    rng = np.random.default_rng(20261207)
    starts = rng.integers(0, n, size=(4000, math.ceil(n / length)))
    offsets = np.arange(length)
    indices = ((starts[:, :, None] + offsets) % n).reshape(4000, -1)[:, :n]
    means = differences[indices].mean(axis=1)
    return np.quantile(means, [.025, .975]).tolist()


def summarize(periods, trades):
    evaluated = [p for p in periods if p["state"] == "evaluated"]
    metrics = dict.fromkeys(METRIC_KEYS)
    active = sum(p["signalAssets"] > 0 for p in evaluated)
    cash = len(evaluated) - active
    metrics.update(independentPeriods=len(evaluated), activeSignalPeriods=active, cashPeriods=cash,
                   averageCashWeight=cash / len(evaluated) if evaluated else None,
                   signalTrades=len(trades), excessCI=[None, None])
    if not evaluated:
        return metrics, []
    nav = benchmark = peak = 1.
    fees = drawdown = 0.
    series = [dict(date=evaluated[0]["signalDate"], strategy=1., benchmark=1., drawdown=0.)]
    for p in evaluated:
        fees += nav * p["fees"]
        nav *= 1 + p["netReturn"]
        benchmark *= 1 + p["benchmarkReturn"]
        peak = max(nav, peak)
        current = 1 - nav / peak
        drawdown = max(drawdown, current)
        series.append(dict(date=p["exitDate"], strategy=nav, benchmark=benchmark, drawdown=current))
    diffs = np.array([p["excessReturn"] for p in evaluated])
    metrics["excessCI"] = circular_block_ci(diffs)
    metrics.update(totalReturn=nav-1, benchmarkReturn=benchmark-1, excessReturn=nav-benchmark,
                   maxDrawdown=drawdown, fees=fees, excessMean=float(diffs.mean()),
                   winRate=sum(t["netReturn"] > 0 for t in trades)/len(trades) if trades else None)
    return metrics, series


def verdict(metrics, age, skipped):
    n, ci = metrics["independentPeriods"], metrics["excessCI"]
    reasons = []
    if age:
        reasons.append(f"行情落后 {age} 个已完成市场日，需更新后重验。")
    if skipped:
        reasons.append(f"{skipped} 个留出批次无法完整定价，缺口可能改变比较结果。")
    if not metrics["signalTrades"]:
        reasons.append("可评价留出期间没有信号成交样本。")
    active = metrics["activeSignalPeriods"]
    if active < 12:
        reasons.append(f"实际发生信号的验证批次为 {active} 个，方向性判断至少需要 12 个。")
    if n < 12:
        reasons.append(f"仅有 {n} 个可评价时间批次，尚不足以作淘汰判断。")
    if ci[0] is None:
        reasons.append("批次数不足或差额无可估计的波动，无法给出差额区间。")
    elif ci[0] <= 0 <= ci[1]:
        reasons.append("批次平均收益差额的区间包含零，方向未确定。")
    if not reasons and ci[1] < 0:
        return dict(code="reject", title="淘汰当前规则", summary="留出批次的平均收益差额区间整体低于零。",
                    reasons=[f"{n} 个同口径验证批次支持本轮淘汰判断。"],
                    nextSteps=["保留本次记录。若改变规则，另建研究并使用新的验证时段。"])
    if n < 30:
        reasons.append(f"进入模拟观察要求至少 30 个验证批次，当前为 {n} 个。")
    if metrics["totalReturn"] is not None and metrics["totalReturn"] <= 0:
        reasons.append("留出期扣费后的组合收益未高于零。")
    if metrics["maxDrawdown"] is not None and metrics["maxDrawdown"] > .1:
        reasons.append("分段净值最大回撤超过 10%。")
    if reasons:
        return dict(code="more_evidence", title="补充证据", summary=reasons[0], reasons=reasons,
                    nextSteps=["按原规则补充完整行情和新的不重叠时间批次，然后再次验证。"])
    return dict(code="paper_observation", title="进入模拟观察", summary="本轮历史证据达到模拟记录候选条件。",
                reasons=["平均差额区间下界为正，扣费后收益为正，分段期末最大回撤不超过 10%。"],
                nextSteps=["冻结规则，从下一次信号起模拟记录实际可成交价格、费用与偏差。"])


def run_research(project_root, plan, expected_hash=None):
    inspected, frame, days = prepare(project_root, plan)
    data = inspected["data"]
    validation = dict(trainStart=None, trainEnd=None, testStart=None, testEnd=None,
                      holdDays=plan["holdDays"], embargoDays=plan["holdDays"], independentPeriods=0,
                      activeSignalPeriods=0, cashPeriods=0, averageCashWeight=None, blockLength=None,
                      baseline=BASELINE, method=METHOD,
                      intervalMethod="固定随机种子 20261207，以可评价的不重叠批次为时间顺序，做 4,000 次循环移动块重采样。块长为批次数立方根向上取整且至少为 2，取平均收益差额的 95% 分位区间。")
    metrics, series = summarize([], [])
    report = dict(schema="investor-report.v1", status="blocked", plan=plan, data=data,
                  metrics=metrics, validation=validation, series=series, periods=[], trades=[],
                  qualityChecks=inspected["checks"], limitations=inspected["limitations"])
    if inspected["status"] == "blocked" or (expected_hash is not None and expected_hash != data["dataHash"]):
        changed = expected_hash is not None and expected_hash != data["dataHash"]
        reason = "数据指纹已改变，请重新预检并核对研究范围。" if changed else inspected["checks"][-1]["detail"]
        report.update(error=dict(code="DATA_HASH_CHANGED" if changed else "DATA_BLOCKED", message=reason),
                      verdict=dict(code="more_evidence", title="数据尚未就绪", summary=reason, reasons=[reason],
                                   nextSteps=inspected["repairActions"] or ["重新检查数据范围。"]))
        return report
    panels = matrices(frame, days, data["eligible"], plan)
    names = {a["code"]: a["name"] for a in data["eligible"]}
    split = int(len(days) * .7)
    start = split + plan["holdDays"]
    train, _ = evaluate_batches(days, panels[-1], split, panels, names, plan, False)
    periods, trades = evaluate_batches(days, start, len(days), panels, names, plan, True)
    metrics, series = summarize(periods, trades)
    skipped = [p for p in periods if p["state"] == "skipped"]
    train_valid = [p for p in train if p["state"] == "evaluated"]
    validation.update(trainStart=days[0], trainEnd=days[split-1], testStart=days[start], testEnd=days[-1],
                      independentPeriods=metrics["independentPeriods"], skippedPeriods=len(skipped),
                      activeSignalPeriods=metrics["activeSignalPeriods"], cashPeriods=metrics["cashPeriods"],
                      averageCashWeight=metrics["averageCashWeight"], blockLength=block_length(metrics["independentPeriods"]),
                      skippedReasons=[dict(signalDate=p["signalDate"], reason=p["reason"]) for p in skipped],
                      trainDiagnostics=dict(independentPeriods=len(train_valid),
                                            skippedPeriods=len(train)-len(train_valid),
                                            signalTrades=sum(p["signalAssets"] for p in train_valid),
                                            excessMean=float(np.mean([p["excessReturn"] for p in train_valid])) if train_valid else None),
                      lastEvaluatedExit=series[-1]["date"] if series else None,
                      unusedTailDays=(len(days)-1-start) % plan["holdDays"])
    check(inspected, "matched", "留出批次", "warn" if skipped else "pass",
          f"{metrics['independentPeriods']} 个可评价批次，{len(skipped)} 个跳过。")
    if skipped:
        report["limitations"].append("净值仅复合可完整评价的批次，跳过区间没有收益估计。")
    report.update(status="completed", metrics=metrics, periods=periods, trades=trades, series=series,
                  verdict=verdict(metrics, data["ageTradingDays"], len(skipped)))
    return report


def main():
    try:
        request = json.load(sys.stdin)
        root, plan = request["projectRoot"], request["plan"]
        if request["action"] == "preflight":
            result = preflight(root, plan)
        elif request["action"] == "run":
            result = run_research(root, plan, request.get("dataHash"))
        else:
            raise ValueError("未知的研究操作。")
        print(json.dumps(result, ensure_ascii=False, allow_nan=False))
    except (TypeError, ValueError, KeyError):
        print(json.dumps({"error": {"code": "INVALID_REQUEST", "message": "研究请求格式或参数无效。"}}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
