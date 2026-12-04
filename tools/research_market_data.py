"""Acquire one selected provider into a private job directory, without publishing it."""
from __future__ import annotations

import hashlib
import io
import json
import re
import shutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime
from functools import partial
from pathlib import Path
from subprocess import TimeoutExpired
from threading import Lock
from types import SimpleNamespace

import numpy as np
import pandas as pd
import requests

from market_data_refresh import (CHINA, atomic_json, expected_trade_date, normalize_sina,
                                 read_json, validate_history)

CALENDAR_SOURCE = "akshare.tool_trade_date_hist_sina"
FIELDS = ["date", "code", "name", "open", "close", "high", "low", "volume",
          "amount", "source", "adjust", "volume_unit"]


class ResearchError(ValueError):
    """Only these controlled messages may be returned to the browser."""


def network_failure(error):
    if isinstance(error, ResearchError):
        return None
    if isinstance(error, requests.HTTPError):
        return getattr(error.response, "status_code", None)
    if isinstance(error, (TimeoutExpired, requests.Timeout, TimeoutError)):
        return "timeout"
    if isinstance(error, (requests.ConnectionError, ConnectionError)):
        return "connection"
    # The legacy Sina subprocess adapter wraps a Python traceback in ValueError.
    if isinstance(error, ValueError):
        last_line = str(error).strip().splitlines()[-1:] or [""]
        match = re.search(r"(?:^|\.)(?:HTTPError|HTTPStatusError):\s*(\d{3})\b", last_line[0])
        if match:
            return int(match[1])
        if re.search(r"(?:^|\.)(?:ReadTimeout|ConnectTimeout|TimeoutError):", last_line[0]):
            return "timeout"
        if re.search(r"(?:^|\.)(?:ConnectionError|ConnectionResetError|ProxyError|NameResolutionError|RemoteDisconnected):", last_line[0]):
            return "connection"
    return None


class ProviderRequests:
    """One shared clock for a job's two download threads, including retries."""
    def __init__(self, interval, retries, clock, sleep):
        self.interval = max(0.6, interval)
        self.retries = min(1, max(0, retries))
        self.clock, self.sleep = clock, sleep
        self.lock, self.next_start = Lock(), 0.0

    def call(self, operation, *args, **kwargs):
        for attempt in range(self.retries + 1):
            with self.lock:
                wait = self.next_start - self.clock()
                if wait > 0:
                    self.sleep(wait)
                self.next_start = self.clock() + self.interval
            try:
                return operation(*args, **kwargs)
            except Exception as error:
                failure = network_failure(error)
                retryable = (failure in ("timeout", "connection", 429)
                             or isinstance(failure, int) and 500 <= failure < 600)
                if attempt == self.retries or not retryable:
                    raise


def direct(operation, *args, **kwargs):
    return operation(*args, **kwargs)


def get_response(session, url, **kwargs):
    response = session.get(url, **kwargs)
    response.raise_for_status()
    return response


def eastmoney_bars(code, name, start, end, timeout, session, call):
    market = "1" if code.startswith("6") else "0"
    response = call(
        get_response, session, "https://push2his.eastmoney.com/api/qt/stock/kline/get",
        params={"secid": f"{market}.{code}", "fields1": "f1,f2,f3,f4,f5,f6",
                "fields2": "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61",
                "klt": "101", "fqt": "1", "beg": start.replace("-", ""), "end": end.replace("-", "")},
        headers={"User-Agent": "Mozilla/5.0 M-quant daily research"}, timeout=(5, timeout))
    payload = response.json()
    stock = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(stock, dict) or str(payload.get("rc", 0)) != "0":
        raise ResearchError("东方财富未返回有效的个股日线响应。")
    if stock.get("code") != code or str(stock.get("market")) != market:
        raise ResearchError("东方财富返回的股票代码或证券市场与请求不一致。")
    keys = ["date", "open", "close", "high", "low", "volume", "amount",
            "amplitude", "change_pct", "change_amount", "turnover"]
    rows = stock.get("klines")
    if not isinstance(rows, list) or not rows:
        raise ResearchError("东方财富未返回请求区间的日线。")
    frame = pd.DataFrame([row.split(",") for row in rows], columns=keys)
    frame["code"], frame["name"] = code, name
    frame["source"], frame["adjust"] = "eastmoney.daily.qfq", "qfq"
    return frame


def decode_sina():
    """Child process only: run the installed AkShare parser with the fetched response bodies."""
    import akshare as ak
    from importlib import import_module
    payload = json.load(sys.stdin)
    bodies = payload["bodies"]

    def replay(url):
        # Unexpected requests must never bypass the job's HTTP pacing or source check.
        return SimpleNamespace(status_code=200, text=bodies[url])

    module = import_module(ak.stock_zh_a_daily.__module__)
    module.http = SimpleNamespace(get=replay)
    frame = ak.stock_zh_a_daily(symbol=payload["symbol"], start_date=payload["start"],
                                end_date=payload["end"], adjust="qfq")
    print(frame.to_json(orient="records", date_format="iso"))


def sina_bars(code, name, start, end, timeout, session, call):
    from akshare.stock.cons import (zh_sina_a_stock_amount_url, zh_sina_a_stock_hist_url,
                                    zh_sina_a_stock_qfq_url)
    symbol = ("sh" if code.startswith("6") else "sz") + code
    urls = [zh_sina_a_stock_hist_url.format(symbol), zh_sina_a_stock_amount_url.format(symbol, symbol),
            zh_sina_a_stock_qfq_url.format(symbol)]
    # Each individual response is checked before its text reaches AkShare's parser.
    bodies = {url: call(get_response, session, url, timeout=(5, timeout)).text for url in urls}
    payload = {"symbol": symbol, "start": start.replace("-", ""), "end": end.replace("-", ""), "bodies": bodies}
    completed = subprocess.run([sys.executable, str(Path(__file__).resolve()), "--decode-sina"],
                               input=json.dumps(payload, ensure_ascii=False), encoding="utf-8",
                               stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=max(20, timeout * 3))
    if completed.returncode:
        raise ResearchError("新浪返回的历史行情、股本或前复权因子无法解析。")
    raw = pd.read_json(io.StringIO(completed.stdout))
    if raw.empty:
        raise ResearchError("新浪未返回请求区间的前复权日线。")
    frame = normalize_sina(raw)
    frame["date"] = pd.to_datetime(frame["date"]).dt.strftime("%Y-%m-%d")
    frame["code"], frame["name"] = code, name
    frame["source"], frame["adjust"] = "sina.daily.qfq", "qfq"
    return frame


def fetch_selected(source, code, name, start, end, timeout, session, *, call=direct):
    if source == "eastmoney":
        return eastmoney_bars(code, name, start, end, timeout, session, call)
    if source == "sina":
        return sina_bars(code, name, start, end, timeout, session, call)
    if source != "tencent":
        raise ResearchError("所选来源不支持研究日线。")
    symbol = ("sh" if code.startswith("6") else "sz") + code
    rows = []
    # Keep each window below Tencent's row cap and recheck the last bar at each seam.
    for year in range(int(start[:4]), int(end[:4]) + 1):
        since, until = max(start, f"{year}-01-01"), min(end, f"{year}-12-31")
        if rows:
            since = rows[-1][0]
        response = call(get_response, session, "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get",
                               params={"param": f"{symbol},day,{since},{until},640,qfq"},
                               headers={"User-Agent": "Mozilla/5.0 M-quant daily research"},
                               timeout=(5, timeout))
        payload = response.json()
        if not isinstance(payload, dict) or str(payload.get("code", 0)) != "0":
            raise ResearchError("腾讯接口返回错误状态，无法核验该区间。")
        data = payload.get("data")
        stock = data.get(symbol) if isinstance(data, dict) else None
        if not isinstance(stock, dict):
            raise ResearchError("腾讯响应未包含请求的股票代码。")
        adjusted = stock.get("qfqday")
        if isinstance(adjusted, list) and not adjusted and not rows and not stock.get("day"):
            # The requested symbol is present but has no bars before listing.
            continue
        if not isinstance(adjusted, list) or not adjusted:
            raise ResearchError("腾讯未返回明确的 qfqday 前复权历史。")
        window = [row[:6] for row in adjusted]
        if any(not since <= row[0] <= until for row in window):
            raise ResearchError("腾讯返回了请求区间外的行情。")
        if rows:
            anchor = rows[-1]
            if (window[0][0] != anchor[0] or
                    any(float(a) != float(b) for a, b in zip(window[0][1:], anchor[1:]))):
                raise ResearchError("腾讯分段前复权衔接价格或成交量不一致。")
            window = window[1:]
        rows.extend(window)
    if not rows:
        raise ResearchError("腾讯未返回研究区间的实际前复权日线。")
    frame = pd.DataFrame(rows, columns=["date", "open", "close", "high", "low", "volume"])
    frame["code"], frame["name"] = code, name
    frame["source"], frame["adjust"], frame["amount"] = "tencent.daily.qfq", "qfq", np.nan
    return frame


def checked_dates(calendar):
    if not isinstance(calendar, dict) or calendar.get("source") != CALENDAR_SOURCE:
        return []
    dates = calendar.get("dates", [])
    if not isinstance(dates, list) or not dates or dates != sorted(set(dates)):
        return []
    try:
        if any(date.fromisoformat(day).isoformat() != day for day in dates):
            return []
    except (TypeError, ValueError):
        return []
    return dates


def trading_calendar(root, job_dir, now, request):
    today = now.astimezone(CHINA).date().isoformat()
    as_of = request["requestedAsOf"]
    cutoff = min(today, as_of or today)
    dates = checked_dates(read_json(root / "outputs/live-market-data/calendar.json", {}))
    if not dates or dates[-1] < cutoff:
        import akshare as ak
        raw = ak.tool_trade_date_hist_sina()
        document = {"source": CALENDAR_SOURCE, "fetched_on": today,
                    "dates": sorted({str(value)[:10] for value in raw["trade_date"]})}
        dates = checked_dates(document)
        if dates and dates[-1] >= cutoff:
            atomic_json(job_dir / "calendar.json", document)
    if not dates or dates[-1] < cutoff:
        raise ResearchError("真实交易日历未覆盖评价日期。")
    if cutoff == today:
        target = expected_trade_date(dates, now, request["completedBarAfter"])
    else:
        target = max((day for day in dates if day <= cutoff), default="")
    calendar = [day for day in dates if request["startDate"] <= day <= target]
    if not calendar:
        raise ResearchError("评价日期之前没有所需区间的交易日。")
    return calendar


def provider_error(error):
    if isinstance(error, ResearchError):
        return str(error)
    failure = network_failure(error)
    if failure == "timeout":
        return "来源请求超时。"
    if isinstance(failure, int):
        return f"来源返回 HTTP {failure}。"
    if failure == "connection" or isinstance(error, OSError):
        return "无法连接所选来源。"
    if str(error) == "数据源未返回目标交易日，不能把旧数据标记为更新成功":
        return "来源未返回目标交易日。"
    return "来源未返回可解析的前复权日线。"


def collect(root, job_dir, request, *, now=None, fetcher=None, clock=time.monotonic, sleep=time.sleep):
    now = (now or datetime.now(CHINA)).astimezone(CHINA)
    stocks, source = request["stocks"], request["source"]
    progress = dict(requested=len(stocks), completed=0, failed=0, failures=[])
    progress_path = job_dir / "progress.json"
    atomic_json(progress_path, progress)
    if source not in {"sina", "eastmoney", "tencent"}:
        raise ResearchError("所选来源不支持研究日线。")
    if source == "tencent" and request["requireAmount"]:
        raise ResearchError("腾讯日线缺少真实成交额，无法使用成交额因子。")
    try:
        calendar = trading_calendar(root, job_dir, now, request)
    except ResearchError:
        raise
    except Exception as exc:
        raise ResearchError("未取得覆盖评价日期的真实交易日历。") from exc
    target = calendar[-1]
    pacing = ProviderRequests(request.get("sourceIntervalSeconds", 0.6), request.get("retries", 1), clock, sleep)
    call = pacing.call
    if source == "sina":
        # The two stock parsers may overlap. Admit only one AkShare input transfer at a time
        # so request preparation in one thread cannot bunch the actual GETs together.
        sina_transfer = Lock()
        def call(operation, *args, **kwargs):
            with sina_transfer:
                return pacing.call(operation, *args, **kwargs)
    fetch = partial(fetch_selected, call=call) if fetcher is None else partial(pacing.call, fetcher)

    def acquire(stock):
        code, name = stock["code"], stock["name"]
        with requests.Session() as session:
            frame = fetch(source, code, name, request["startDate"], target, request["timeout"], session)
        if frame.empty or "source" not in frame or not frame.source.eq(source + ".daily.qfq").all():
            raise ResearchError("股票数据来源与所选来源不符。")
        try:
            frame = validate_history(frame, code, request["startDate"], target, calendar, request["minHistoryDays"])
        except (ValueError, TypeError, KeyError) as exc:
            # Known validation failures have no external text, URLs or credentials.
            reason = str(exc)
            safe = {"行情字段不完整", "数据源返回了目标日期之后的行情", "目标交易日缺失",
                    "交易日期重复或不在交易日历中", "股票代码或复权口径不一致",
                    "价格或成交量无效", "OHLC 高低价关系无效", f"有效历史不足 {request['minHistoryDays']} 日"}
            raise ResearchError(reason if reason in safe else "行情数值或日期无效。") from exc
        if "volume_unit" in frame and not frame.volume_unit.eq("hands").all():
            raise ResearchError("来源成交量单位不符。")
        frame["volume_unit"] = "hands"
        if "amount" not in frame:
            frame["amount"] = np.nan
        amount = frame["amount"].dropna()
        if not np.isfinite(amount).all() or (amount < 0).any():
            raise ResearchError("来源成交额数值无效。")
        if request["requireAmount"] and frame.amount.isna().any():
            raise ResearchError("成交额因子需要每行真实成交额，所选历史存在缺失。")
        frame["name"] = name
        return frame[FIELDS]

    frames = []
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = {pool.submit(acquire, stock): stock for stock in stocks}
        for future in as_completed(futures):
            stock = futures[future]
            progress["currentCode"] = stock["code"]
            try:
                frames.append(future.result())
                progress["completed"] += 1
            except Exception as exc:
                progress["failed"] += 1
                progress["failures"].append({**stock, "error": provider_error(exc)})
            atomic_json(progress_path, progress)
    if progress["failed"] or not frames:
        return {"state": "failed", "progress": progress, "error": "所选来源未覆盖全部股票，未发布本次快照。"}

    frame = pd.concat(frames, ignore_index=True).sort_values(["date", "code"])
    candidate = job_dir / "candidate"
    candidate.mkdir()
    try:
        frame.to_csv(candidate / "daily.csv", index=False, encoding="utf-8")
        atomic_json(candidate / "calendar.json", {"source": CALENDAR_SOURCE, "dates": calendar})
        manifest = {key: request[key] for key in ("snapshotId", "scope", "source", "sourceLabel",
                                                   "requestedAsOf", "stocks", "poolHash", "requestHash")}
        manifest.update(schemaVersion="research-market-data.v1", createdAt=datetime.now(CHINA).isoformat(),
                        targetDate=target, firstDate=frame.date.min(), lastDate=frame.date.max(),
                        assets=len(stocks), rows=len(frame), dataPath="daily.csv", calendarPath="calendar.json",
                        adjustment="qfq", volumeUnit="hands",
                        coverage={key: progress[key] for key in ("requested", "completed", "failed", "failures")})
        for field, file in (("dataHash", "daily.csv"), ("calendarHash", "calendar.json")):
            manifest[field] = hashlib.sha256((candidate / file).read_bytes()).hexdigest()
        atomic_json(candidate / "manifest.json", manifest)
    except Exception:
        shutil.rmtree(candidate)
        raise
    return {"state": "succeeded", "progress": progress}


def main():
    try:
        data = json.load(sys.stdin)
        root = Path.cwd()
        job_dir = root / "outputs/research-market-data/jobs" / data["jobId"]
        result = collect(root, job_dir, data)
    except Exception as exc:
        result = {"state": "failed", "error": str(exc) if isinstance(exc, ResearchError) else "研究日线任务无法完成。"}
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    if sys.argv[1:] == ["--decode-sina"]:
        decode_sina()
    else:
        main()
