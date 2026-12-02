"""第2阶段：只读验证真实数据源，保存小样本与缺口，不生成回测收益。"""
from __future__ import annotations

import argparse
import csv
import hashlib
import importlib.util
import json
import math
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VERSION = "2.0.0"
TZ = timezone(timedelta(hours=8))
STATUSES = {"verified_sample", "partial", "empty", "network_error", "invalid_response", "auth_required", "dependency_unavailable", "not_tested"}
PRICE_FIELDS = ["date", "open", "close", "high", "low", "volume"]
REQUIRED = [
    ("historical_daily", "2009年历史不复权行情"),
    ("recent_daily", "上一交易日增量行情"),
    ("benchmark", "历史与近期基准指数"),
    ("historical_constituents", "带生效日期的历史成分股"),
    ("delisted_history", "退市股票的历史行情和证券主表"),
    ("trading_status", "历史ST、停牌、涨跌停及上市天数"),
    ("corporate_actions", "不复权价格、复权因子和公司行动"),
    ("calendar", "完整交易日历及上一交易日解析"),
    ("fee_rules", "有官方来源的生效日期税费表"),
]


def dump(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")


def number(value):
    try:
        value = float(value)
        return value if math.isfinite(value) else None
    except (TypeError, ValueError):
        return None


def inspect_rows(rows, start, end, adjusted=False):
    """不清洗异常、不补行；检查目标窗口、字段和原始价格。"""
    errors, warnings, seen = [], [], set()
    for i, row in enumerate(rows):
        d = str(row.get("date", ""))[:10]
        try:
            date.fromisoformat(d)
        except ValueError:
            errors.append({"row": i, "issue": "invalid_date"})
            continue
        if not start <= d <= end:
            errors.append({"row": i, "issue": "outside_requested_window", "date": d})
        if d in seen:
            errors.append({"row": i, "issue": "duplicate_date", "date": d})
        seen.add(d)
        prices = {k: number(row.get(k)) for k in ["open", "close", "high", "low"]}
        if any(v is None for v in prices.values()):
            errors.append({"row": i, "issue": "missing_ohlc", "date": d})
            continue
        if min(prices.values()) <= 0:
            (warnings if adjusted else errors).append({"row": i, "issue": "non_positive_adjusted_price" if adjusted else "non_positive_execution_price", "date": d})
        if prices["high"] < max(prices["open"], prices["close"], prices["low"]) - 1e-8 or prices["low"] > min(prices["open"], prices["close"], prices["high"]) + 1e-8:
            errors.append({"row": i, "issue": "ohlc_shape", "date": d})
        volume = number(row.get("volume"))
        if volume is None or volume < 0:
            errors.append({"row": i, "issue": "invalid_volume", "date": d})
    dates = sorted(seen)
    return {"rows": len(rows), "firstDate": dates[0] if dates else None, "lastDate": dates[-1] if dates else None,
            "fields": sorted(set().union(*(set(r) for r in rows))) if rows else [],
            "errors": errors[:30], "errorCount": len(errors), "warnings": warnings[:30], "warningCount": len(warnings),
            "status": "empty" if not rows else "partial" if errors or warnings else "verified_sample"}


def request_bytes(url, timeout):
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 M-quant data-source-verification", "Referer": "https://finance.sina.com.cn/"})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        body = response.read(8_000_000)
        return body, response.status, dict(response.headers)


def eastmoney_url(security, start, end, adjust="raw"):
    code, market = security[2:], "1" if security.startswith("sh") else "0"
    return "https://push2his.eastmoney.com/api/qt/stock/kline/get?" + urllib.parse.urlencode({
        "secid": f"{market}.{code}", "fields1": "f1,f2,f3,f4,f5,f6", "fields2": "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61",
        "klt": "101", "fqt": {"raw": "0", "qfq": "1", "hfq": "2"}[adjust], "beg": start.replace("-", ""), "end": end.replace("-", ""),
    })


def tencent_url(security, start, end, adjust="raw"):
    return "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?" + urllib.parse.urlencode({"param": f"{security},day,{start},{end},320,{'' if adjust == 'raw' else adjust}"})


def decode_rows(provider, payload, security, adjust):
    if provider == "eastmoney":
        if payload.get("rc") != 0:
            raise ValueError("接口返回非零rc")
        node = payload.get("data") or {}
        rows = []
        for line in node.get("klines") or []:
            values = line.split(",")
            if len(values) < 11:
                raise ValueError("行情字段不足11列")
            row = dict(zip(["date", "open", "close", "high", "low", "volume", "amount", "amplitude", "change_pct", "change_amount", "turnover"], values))
            rows.append(row)
        return rows
    if payload.get("code") != 0:
        raise ValueError("接口返回非零code")
    node = (payload.get("data") or {}).get(security) or {}
    key = "day" if adjust == "raw" else f"{adjust}day"
    # 请求复权但只返回原价时，不冒称复权数据成功。
    if adjust != "raw" and key not in node and node.get("day"):
        raise ValueError("请求的复权字段缺失，不能将day冒充复权序列")
    return [dict(zip(PRICE_FIELDS, line[:6])) for line in node.get(key, [])]


def plan_probes(as_of):
    # 截止日排除当日，不用自然日推断上一交易日。
    recent_end = (as_of - timedelta(days=1)).isoformat()
    recent_start = (as_of - timedelta(days=18)).isoformat()
    cases = [
        ("old_sh_raw", "historical_daily", "sh600000", "2009-01-01", "2009-01-20", "raw"),
        ("old_sz_raw", "historical_daily", "sz000001", "2009-01-01", "2009-01-20", "raw"),
        ("old_qfq", "corporate_actions", "sh600000", "2009-01-01", "2009-01-20", "qfq"),
        ("warmup_raw", "historical_daily", "sh600000", "2008-01-01", "2008-01-18", "raw"),
        ("recent_stock", "recent_daily", "sh600000", recent_start, recent_end, "raw"),
        ("recent_sz", "recent_daily", "sz000001", recent_start, recent_end, "raw"),
        ("benchmark_old", "benchmark", "sh000300", "2009-01-01", "2009-01-20", "raw"),
        ("benchmark_recent", "calendar", "sh000300", recent_start, recent_end, "raw"),
        ("delisted_old", "delisted_history", "sh600001", "2009-01-01", "2009-01-20", "raw"),
        ("suspension_window", "trading_status", "sz000002", "2015-12-21", "2015-12-31", "raw"),
        ("action_raw", "corporate_actions", "sh600000", "2023-06-01", "2023-07-31", "raw"),
        ("action_qfq", "corporate_actions", "sh600000", "2023-06-01", "2023-07-31", "qfq"),
        ("recent_star", "recent_daily", "sh688981", recent_start, recent_end, "raw"),
        ("recent_chinext", "recent_daily", "sz300750", recent_start, recent_end, "raw"),
    ]
    return [{"id": f"{provider}_{name}", "provider": provider, "capability": capability, "security": security, "start": start, "end": end, "adjust": adjust}
            for provider in ["eastmoney", "tencent"] for name, capability, security, start, end, adjust in cases]


def probe_http(case, folder, timeout):
    result = {**case, "testedAt": datetime.now(TZ).isoformat(timespec="seconds")}
    url = (eastmoney_url if case["provider"] == "eastmoney" else tencent_url)(case["security"], case["start"], case["end"], case["adjust"])
    result["url"] = url
    begin = time.monotonic()
    try:
        raw, status, headers = request_bytes(url, timeout)
        target = folder / "raw" / f"{case['id']}.json"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(raw)
        result.update({"httpStatus": status, "sha256": hashlib.sha256(raw).hexdigest(), "artifact": str(target.relative_to(ROOT)).replace("\\", "/"), "responseDate": headers.get("Date")})
        payload = json.loads(raw.decode("utf-8-sig"))
        rows = decode_rows(case["provider"], payload, case["security"], case["adjust"])
        result.update(inspect_rows(rows, case["start"], case["end"], case["adjust"] != "raw"))
        result["sample"] = rows[:2] + (rows[-1:] if len(rows) > 2 else [])
        result["dates"] = [r["date"] for r in rows]
        result["volumeUnit"] = "provider_native_unverified"  # 单位需同日跨源对照，不凭字段名称认定。
        if case["capability"] == "trading_status":
            result["limitation"] = "K线空缺不能证明停牌；本接口未返回历史停牌、ST或涨跌停状态。"
        if case["capability"] == "corporate_actions":
            result["limitation"] = "原价/复权价样本不能代替独立公司行动、复权因子或可见时间。"
        if case["capability"] == "delisted_history":
            result["limitation"] = "单只退市样本成功不代表完整退市证券主表或历史股票池。"
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        result.update(status="network_error", errorType=type(error).__name__, error=str(error)[:250])
    except (ValueError, KeyError, TypeError) as error:
        result.update(status="invalid_response", errorType=type(error).__name__, error=str(error)[:250])
    result["elapsedSeconds"] = round(time.monotonic() - begin, 3)
    return result


def local_audit(sample_limit=24):
    folder = ROOT / "outputs/sources/akshare/raw/a_share_daily"
    files = sorted(folder.glob("*.csv"))
    preferred = [folder / f"{code}.csv" for code in ["000001", "000002", "000013", "000418", "300750", "600000", "600001", "600519", "688981"]]
    chosen = list(dict.fromkeys([p for p in preferred if p.exists()] + files[:sample_limit]))[:sample_limit]
    samples = []
    for p in chosen:
        with p.open(encoding="utf-8-sig", newline="") as handle:
            reader = csv.DictReader(handle)
            fields = reader.fieldnames or []
            rows = list(reader)
        dates = sorted(r["date"] for r in rows)
        samples.append({"file": str(p.relative_to(ROOT)).replace("\\", "/"), "rows": len(rows), "firstDate": dates[0] if dates else None,
                        "lastDate": dates[-1] if dates else None, "fields": fields,
                        "sources": dict(Counter(r.get("source", "unknown") for r in rows)),
                        "adjustments": dict(Counter(r.get("adjust", "unknown") for r in rows)),
                        "amountPresentRows": sum(number(r.get("amount")) is not None for r in rows),
                        "hasExplicitTradingStatus": all(k in fields for k in ["is_st", "paused", "high_limit", "low_limit"]),
                        "sha256": hashlib.sha256(p.read_bytes()).hexdigest()})
    return {"status": "partial", "cacheFiles": len(files), "sampleCount": len(samples), "samples": samples,
            "boundary": "只读样本审计，不把旧汇总文件或24只样本等同全库重审；不修改缓存。"}


def credentials_summary():
    """只报告是否存在，不输出值、不保存凭证、不读取无关配置。"""
    found = {k: bool(os.environ.get(k)) for k in ["JQ_ACCOUNT", "JQ_PASSWORD", "JOINQUANT_ACCOUNT", "JOINQUANT_PASSWORD"]}
    for relative in [".env.joinquant.local", ".env.joinquant", "platform/quant-factor-platform/.env.joinquant"]:
        p = ROOT / relative
        if not p.exists():
            continue
        for line in p.read_text(encoding="utf-8-sig").splitlines():
            match = re.match(r"\s*([A-Z_]+)\s*=\s*(.*?)\s*$", line)
            if match and match[1] in found and match[2].strip("\"'"):
                found[match[1]] = True
    return {"accountPresent": found["JQ_ACCOUNT"] or found["JOINQUANT_ACCOUNT"],
            "passwordPresent": found["JQ_PASSWORD"] or found["JOINQUANT_PASSWORD"],
            "clientInstalled": importlib.util.find_spec("jqdatasdk") is not None}


def cross_check(results, folder):
    output = []
    by_id = {r["id"]: r for r in results}
    for suffix in ["old_sh_raw", "old_sz_raw", "recent_stock", "benchmark_old", "benchmark_recent"]:
        a, b = [by_id.get(f"{provider}_{suffix}", {}) for provider in ["eastmoney", "tencent"]]
        if a.get("status") != "verified_sample" or b.get("status") != "verified_sample":
            output.append({"case": suffix, "status": "not_tested", "reason": "至少一个来源未通过样本校验"})
            continue
        def all_rows(r):
            payload = json.loads((ROOT / r["artifact"]).read_text(encoding="utf-8-sig"))
            return {row["date"]: row for row in decode_rows(r["provider"], payload, r["security"], r["adjust"])}
        left, right = all_rows(a), all_rows(b)
        overlap = sorted(set(left) & set(right))
        deltas = [abs(float(left[d]["close"]) - float(right[d]["close"])) for d in overlap]
        ratios = [float(left[d]["volume"]) / float(right[d]["volume"]) for d in overlap if number(right[d]["volume"]) and number(left[d]["volume"]) is not None]
        output.append({"case": suffix, "status": "verified_sample" if overlap and max(deltas) <= .011 else "partial",
                       "matchedDates": len(overlap), "maxCloseAbsoluteDifference": max(deltas) if deltas else None,
                       "eastmoneyToTencentVolumeRatioRange": [min(ratios), max(ratios)] if ratios else None,
                       "boundary": "同日不复权收盘价对照；不证明来源独立或全部字段一致。"})
    return output


def capability_matrix(results, credentials, optional):
    by_capability = {}
    for key, label in REQUIRED:
        evidence = [r for r in results if r["capability"] == key]
        successful = [r["id"] for r in evidence if r["status"] == "verified_sample"]
        extra = [p["id"] for p in optional.get("probes", []) if p["capability"] == key and p["status"] == "verified_sample"]
        verified = key in {"historical_daily", "benchmark"} and len(successful) >= 2
        # K线、单只退市样本、近期窗口或授权检测，不能证明完整历史状态/日历/公司行动能力。
        by_capability[key] = {"label": label, "status": "verified_sample" if verified else "partial" if successful else "unverified",
                              "successfulProbeIds": successful + [f"baostock_{p}" for p in extra],
                              "formalReady": False,
                              "reason": "小样本通过，完整覆盖和授权仍待数据库阶段验证" if verified else "尚未取得满足正式回测要求的完整输入或证明"}
    return by_capability


def markdown(report):
    lines = ["# 策略回测第2阶段：真实数据源验证报告", "", f"验证时间：{report['generatedAt']}。版本：{VERSION}。", "",
             "本报告只记录真实请求、原始小样本和本地只读审计。没有生成、插值、补造行情或任何回测绩效。", "",
             "## 验证结论", "", "数据源验证工作已执行，正式回测数据门禁仍未放行。接口返回200或有旧年份K线，不等于历史成分、交易状态、公司行动和近期完整性全部具备。", "",
             "| 能力 | 样本状态 | 正式回测 |", "| --- | --- | --- |"]
    for value in report["capabilities"].values():
        lines.append(f"| {value['label']} | {value['status']} | 未放行 |")
    lines += ["", "## 行情逐请求结果", "", "| 请求ID | 状态 | 行数 | 实际区间 |", "| --- | --- | --- | --- |"]
    for r in report["probes"]:
        lines.append(f"| `{r['id']}` | {r['status']} | {r.get('rows', '—')} | {r.get('firstDate') or '—'} ～ {r.get('lastDate') or '—'} |")
    lines += ["", "## 关键限制", "", "- 近期请求截止日为验证日前一自然日；上一交易日必须由真实交易日历解析，本阶段没有将自然日减一冒充交易日。",
              "- 前复权老价格可能非正；保留原样作为数据特性，不用于成交账本。不复权价格存在非正值时校验不通过。",
              "- 原价和复权价对照不能替代完整复权因子、现金分红/送转/退市处理和可用时间。",
              "- K线缺行或空返回不能证明停牌；缺少明确历史状态时不能模拟为正常成交。",
              "- 当前成分股、当前ST名称及单只退市样本不能替代当时的股票池和证券主表。",
              "- 一次近期采样不能承诺每日更新SLA；连续交易日更新和重试属于第8阶段。",
              "", "## 聚宽权限", "", f"凭证与SDK检测：`{json.dumps(report['joinquant'], ensure_ascii=False)}`。只保存布尔状态，不保存账号密码。",
              "", "## 公开补充来源", "", f"Baostock探测状态：`{report['baostock'].get('status')}`。详见baostock.json；只有真实返回并经过日期校验的字段才计作证据。",
              "", "## 本地缓存", "", f"发现{report['localAudit']['cacheFiles']}个CSV缓存，实际只读审计{report['localAudit']['sampleCount']}个样本；详见local-audit.json。",
              "", "## 第3阶段建议", "", "1. 可先用已核验的不复权行情、基准及来源版本建立小区间存储，保留复权序列分层。",
              "2. 补齐历史成分、历史ST/停牌/涨跌停、上市退市主表、公司行动与完整日历后再运行正式策略。",
              "3. 优先验证聚宽同一来源全字段；没有权限时保留公开行情研究数据，并明确阻断缺失的成交/历史成分能力。",
              "4. 原始响应保存SHA-256，脚本可重跑；不得静默用其他来源或代理字段替代缺口。", "",
              "该阶段完成的是数据源能力核验，不代表2009—2026数据已全部采集，也不代表可以开始正式撮合。", ""]
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--as-of", default=datetime.now(TZ).date().isoformat())
    parser.add_argument("--timeout", type=float, default=12)
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--output", default="")
    parser.add_argument("--offline", action="store_true", help="只复查本地缓存，不将旧网络证据冒充本次在线成功")
    args = parser.parse_args()
    as_of = date.fromisoformat(args.as_of)
    folder = Path(args.output).resolve() if args.output else ROOT / "outputs/backtest-data-verification" / as_of.strftime("%Y%m%d")
    folder.relative_to(ROOT)  # 输出必须在项目内部，避免覆盖无关目录。
    folder.mkdir(parents=True, exist_ok=True)
    local = local_audit()
    dump(folder / "local-audit.json", local)
    credentials = credentials_summary()
    optional = {"provider": "baostock", "status": "dependency_unavailable", "reason": "未安装可用客户端；不推断网络或数据能力"}
    dependency = os.environ.get("MQUANT_PROBE_DEPENDENCIES")
    if dependency:
        sys.path.insert(0, dependency)
    if importlib.util.find_spec("baostock") is not None and not args.offline:
        try:
            child = subprocess.run([sys.executable, str(ROOT / "tools/probe_baostock_stage2.py"), "--as-of", as_of.isoformat(), "--output", str(folder / "baostock.json")],
                                   capture_output=True, text=True, timeout=65, env={**os.environ, "PYTHONPATH": os.pathsep.join(sys.path)})
            optional = json.loads((folder / "baostock.json").read_text(encoding="utf-8")) if child.returncode == 0 else {"provider": "baostock", "status": "network_error", "reason": "客户端探测失败，详见独立诊断"}
        except subprocess.TimeoutExpired:
            optional = {"provider": "baostock", "status": "network_error", "reason": "客户端请求65秒内未结束，已终止独立探测进程"}
    dump(folder / "baostock.json", optional)
    results = []
    plan = plan_probes(as_of)
    if args.offline:
        results = [{**case, "status": "not_tested", "reason": "本次为离线验证"} for case in plan]
    else:
        with ThreadPoolExecutor(max_workers=max(1, min(args.workers, 6))) as executor:
            pending = [executor.submit(probe_http, case, folder, args.timeout) for case in plan]
            for task in as_completed(pending):
                r = task.result()
                results.append(r)
                print(f"[{r['id']}] {r['status']} rows={r.get('rows', 0)}", flush=True)
    results.sort(key=lambda r: r["id"])
    comparisons = cross_check(results, folder)
    report = {"schemaVersion": VERSION, "generatedAt": datetime.now(TZ).isoformat(timespec="seconds"), "asOf": as_of.isoformat(),
              "validationStatus": "completed_with_gaps", "formalBacktestAllowed": False,
              "dataPolicy": "真实小样本和只读审计；无生成、插值、填充或回测绩效；不包含账号密码",
              "joinquant": {**credentials, "status": "not_tested" if credentials["accountPresent"] and credentials["passwordPresent"] else "auth_required"},
              "localAudit": {k: v for k, v in local.items() if k != "samples"}, "baostock": optional,
              "probes": results, "crossChecks": comparisons, "capabilities": capability_matrix(results, credentials, optional),
              "counts": dict(Counter(r["status"] for r in results)),
              "evidenceScope": "sample_only", "feeRules": {"status": "pending_official_evidence", "executionEnabled": False}}
    dump(folder / "report.json", report)
    (folder / "REPORT.md").write_text(markdown(report), encoding="utf-8")
    print(json.dumps({"report": str((folder / "REPORT.md").relative_to(ROOT)), "counts": report["counts"], "formalBacktestAllowed": False}, ensure_ascii=False))


if __name__ == "__main__":
    main()
