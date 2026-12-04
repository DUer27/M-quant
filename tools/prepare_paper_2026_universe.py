#!/usr/bin/env python3
"""Prepare local 2026 A-share daily history for the paper-market monthly chart.

The tool copies verified 2026 rows from the existing qfq cache, fetches only
missing tail dates from Eastmoney, and falls back to Tencent's historical
endpoint when the primary request fails. It never fills or invents a bar.
Generated files stay under ignored outputs/live-market-data/.
"""
from __future__ import annotations

import argparse
import calendar
import contextlib
import csv
import io
import json
import math
import os
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
LIBRARY = ROOT / "platform" / "quant-factor-platform" / "config" / "stock-library.json"
RAW = ROOT / "outputs" / "sources" / "akshare" / "raw" / "a_share_daily"
DATA = ROOT / "outputs" / "live-market-data" / "paper-universe" / "2026-daily-raw"
MANIFEST = DATA / "manifest.json"
FIELDS = [
    "date", "code", "name", "open", "high", "low", "close", "volume",
    "volume_unit", "amount", "turnover_rate_pct", "source", "adjust",
]


def atomic_text(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            handle.write(content)
        os.replace(temp_name, path)
    finally:
        if os.path.exists(temp_name):
            os.unlink(temp_name)


def normalize(code: object) -> str:
    value = str(code or "").strip()
    return value.zfill(6) if value.isdigit() else ""


def number(value: object) -> float | None:
    if value is None or str(value).strip() == "":
        return None
    try:
        result = float(value)
    except (TypeError, ValueError):
        return None
    return result if math.isfinite(result) else None


def source_family(source: object) -> str:
    value = str(source or "").lower()
    if "tencent" in value or value.endswith("_tx"):
        return "tencent"
    if "sina" in value:
        return "sina"
    return "eastmoney"


def canonical_source(family: str) -> str:
    return "tencent.ifzq.kline.raw" if family == "tencent" else "eastmoney.kline.raw"


def normalize_record(raw: dict[str, object], code: str, name: str) -> dict[str, object] | None:
    date_value = str(raw.get("date") or "")[:10]
    if len(date_value) != 10 or date_value[:4] != "2026":
        return None
    try:
        datetime.strptime(date_value, "%Y-%m-%d")
    except ValueError:
        return None
    if raw.get("adjust") not in (None, "", "none"):
        return None
    prices = {key: number(raw.get(key)) for key in ("open", "high", "low", "close")}
    if any(value is None or value <= 0 for value in prices.values()):
        return None
    if prices["high"] < max(prices["open"], prices["close"], prices["low"]):
        return None
    if prices["low"] > min(prices["open"], prices["close"]):
        return None
    volume = number(raw.get("volume"))
    if volume is None or volume < 0:
        return None
    unit = str(raw.get("volume_unit") or "hands").strip().lower()
    unit = "shares" if unit in ("share", "shares") else "hands"
    amount = number(raw.get("amount"))
    turnover = number(raw.get("turnover_rate_pct"))
    if turnover is None:
        turnover = number(raw.get("turnover"))
    return {
        "date": date_value,
        "code": code,
        "name": str(raw.get("name") or name),
        **prices,
        "volume": volume,
        "volume_unit": unit,
        "amount": amount,
        "turnover_rate_pct": turnover,
        "source": str(raw.get("source") or "local.qfq"),
        "adjust": "none",
    }


def read_rows(path: Path, code: str, name: str, end: str) -> dict[str, dict[str, object]]:
    rows: dict[str, dict[str, object]] = {}
    if not path.exists() or path.stat().st_size > 32 * 1024 * 1024:
        return rows
    try:
        with path.open("r", encoding="utf-8-sig", newline="") as handle:
            for raw in csv.DictReader(handle):
                row = normalize_record(raw, code, name)
                if row and row["date"] <= end:
                    rows[str(row["date"])] = row
    except (OSError, UnicodeError, csv.Error):
        return rows
    return rows


def eastmoney_secid(code: str) -> str:
    return ("1." if code.startswith("6") else "0.") + code


def fetch_eastmoney(code: str, name: str, start: str, end: str, timeout: float) -> list[dict[str, object]]:
    params = {
        "secid": eastmoney_secid(code),
        "fields1": "f1,f2,f3,f4,f5,f6",
        "fields2": "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61,f116",
        "klt": "101",
        "fqt": "0",
        "beg": start.replace("-", ""),
        "end": end.replace("-", ""),
    }
    url = "https://push2his.eastmoney.com/api/qt/stock/kline/get?" + urllib.parse.urlencode(params)
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 M-quant"})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        payload = json.loads(response.read().decode("utf-8"))
    data = payload.get("data") or {}
    records = []
    for line in data.get("klines") or []:
        parts = str(line).split(",")
        if len(parts) < 11:
            continue
        records.append({
            "date": parts[0], "code": code, "name": name,
            "open": parts[1], "close": parts[2], "high": parts[3], "low": parts[4],
            "volume": parts[5], "volume_unit": "hands", "amount": parts[6],
            "turnover_rate_pct": parts[10], "source": "eastmoney.kline.raw", "adjust": "none",
        })
    return records


def fetch_tencent_raw(code: str, start: str, end: str) -> list[dict[str, object]]:
    import akshare as ak

    prefix = "" if code.startswith("92") else "sh" if code.startswith("6") else "sz"
    # AkShare's public Tencent endpoint does not expose a per-call timeout in this version.
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        frame = ak.stock_zh_a_hist_tx(
            symbol=prefix + code,
            start_date=start.replace("-", ""),
            end_date=end.replace("-", ""),
            adjust="",
        )
    records = []
    for item in frame.to_dict("records"):
        turnover = number(item.get("turnover"))
        records.append({
            "date": str(item.get("date") or "")[:10],
            "open": item.get("open"), "close": item.get("close"), "high": item.get("high"), "low": item.get("low"),
            "volume": item.get("volume"), "volume_unit": "shares", "amount": item.get("amount"),
            "turnover_rate_pct": turnover * 100 if turnover is not None else None,
            "source": "tencent.ifzq.kline.raw", "adjust": "none",
        })
    return records


def fetch_tencent(code: str, name: str, start: str, end: str, timeout: float) -> list[dict[str, object]]:
    child = subprocess.run([sys.executable, str(Path(__file__).resolve()), "--fetch-tencent", code, start, end],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=max(1.0, timeout))
    if child.returncode:
        raise RuntimeError((child.stderr.strip() or "腾讯历史接口未返回数据")[-240:])
    records = json.loads(child.stdout)
    return [dict(row, code=code, name=name) for row in records]


def write_stock(code: str, rows: dict[str, dict[str, object]]) -> None:
    if not rows:
        return
    output = io.StringIO(newline="")
    writer = csv.DictWriter(output, fieldnames=FIELDS, extrasaction="ignore", lineterminator="\n")
    writer.writeheader()
    for key in sorted(rows):
        writer.writerow(rows[key])
    atomic_text(DATA / (code + ".csv"), output.getvalue())


def aggregate_months(rows: dict[str, dict[str, object]]) -> list[dict[str, object]]:
    months: dict[str, dict[str, object]] = {}
    for date_value in sorted(rows):
        row = rows[date_value]
        month = date_value[:7]
        current = months.get(month)
        volume = number(row.get("volume")) or 0
        if row.get("volume_unit") == "shares":
            volume /= 100
        amount = number(row.get("amount"))
        turnover = number(row.get("turnover_rate_pct"))
        if current is None:
            months[month] = {
                "month": month, "d": date_value, "o": row["open"], "h": row["high"], "l": row["low"], "c": row["close"],
                "v": volume, "amount": amount, "turnoverRate": turnover, "days": 1, "source": row["source"],
            }
        else:
            current["h"] = max(float(current["h"]), float(row["high"]))
            current["l"] = min(float(current["l"]), float(row["low"]))
            current["c"] = row["close"]
            current["v"] = float(current["v"]) + volume
            current["amount"] = None if current["amount"] is None or amount is None else float(current["amount"]) + amount
            current["turnoverRate"] = None if current["turnoverRate"] is None or turnover is None else float(current["turnoverRate"]) + turnover
            current["days"] = int(current["days"]) + 1
            if current["source"] != row["source"]:
                current["source"] = "mixed"
    return list(months.values())


def save_manifest(value: dict[str, object]) -> None:
    atomic_text(MANIFEST, json.dumps(value, ensure_ascii=False, indent=2) + "\n")


def main() -> int:
    parser = argparse.ArgumentParser(description="Prepare all listed A-share 2026 daily rows and monthly chart coverage.")
    parser.add_argument("--end", default="", help="Inclusive as-of date YYYYMMDD; defaults to yesterday in Asia/Shanghai.")
    parser.add_argument("--sleep", type=float, default=0.05, help="Pause between primary history requests.")
    parser.add_argument("--timeout", type=float, default=12.0)
    parser.add_argument("--max-fetch", type=int, default=0, help="Smoke-test limit for network calls; 0 processes the whole universe.")
    parser.add_argument("--workers", type=int, default=4, help="Bounded concurrent stock requests; default 4.")
    parser.add_argument("--fetch-tencent", nargs=3, metavar=("CODE", "START", "END"), help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.fetch_tencent:
        code, start_date, end_date = args.fetch_tencent
        print(json.dumps(fetch_tencent_raw(normalize(code), start_date, end_date), allow_nan=False))
        return 0
    today = datetime.now(ZoneInfo("Asia/Shanghai")).date()
    end = datetime.strptime(args.end, "%Y%m%d").date() if args.end else today - timedelta(days=1)
    if end.year != 2026 or end >= today:
        raise SystemExit("结束日须为2026年且早于今天；默认使用北京时间昨天，避免收录未闭合日K。")
    start = "2026-01-01"
    end_text = end.isoformat()
    library = json.loads(LIBRARY.read_text(encoding="utf-8-sig"))
    stocks = library.get("stocks") or []
    if len(stocks) < 5000 or len({stock.get("code") for stock in stocks}) != len(stocks):
        raise SystemExit("当前股票库不是完整且无重复的沪深北全A名单，停止准备数据。")
    if not 1 <= args.workers <= 12:
        raise SystemExit("--workers 必须为1到12")
    DATA.mkdir(parents=True, exist_ok=True)
    old_manifest = {}
    if MANIFEST.exists():
        try:
            old_manifest = json.loads(MANIFEST.read_text(encoding="utf-8-sig"))
        except (OSError, json.JSONDecodeError):
            old_manifest = {}
    records: list[dict[str, object]] = []
    attempted = completed = failed = 0
    def process_stock(index, stock):
        code, name = normalize(stock.get("code")), str(stock.get("name") or "")
        if not code or len(code) != 6:
            return index, None, 0, 0, 1
        # The staged 2026 cache is authoritative for this view; raw daily files seed it.
        existing = read_rows(DATA / (code + ".csv"), code, name, end_text)
        raw_rows = read_rows(RAW / (code + ".csv"), code, name, end_text)
        candidates = dict(raw_rows)
        candidates.update(existing)
        counts = {}
        latest = {}
        for date_value, row in candidates.items():
            family = source_family(row.get("source"))
            counts[family] = counts.get(family, 0) + 1
            latest[family] = max(latest.get(family, ""), date_value)
        family = "tencent" if code.startswith("92") else max(counts,key=lambda key:(counts[key],latest[key])) if counts else "tencent"
        existing = {date_value: row for date_value, row in candidates.items()
                    if source_family(row.get("source")) == family}
        for row in existing.values():
            row["source"] = canonical_source(family)
        last_day = max(existing) if existing else ""
        state, fetch_error, source = "ready", None, None
        should_fetch = last_day < end_text
        may_fetch = not args.max_fetch or index <= args.max_fetch
        attempts = done = errors = 0
        if should_fetch and may_fetch:
            request_start = (datetime.strptime(last_day, "%Y-%m-%d").date() + timedelta(days=1)).isoformat() if last_day else start
            request_start = max(start, request_start)
            if request_start <= end_text:
                attempts = 1
                new_rows: list[dict[str, object]] = []
                try:
                    if family == "tencent":
                        new_rows = fetch_tencent(code, name, request_start, end_text, max(1.0, args.timeout))
                    else:
                        new_rows = fetch_eastmoney(code, name, request_start, end_text, max(1.0, args.timeout))
                except Exception as error:  # noqa: BLE001
                    fetch_error = family + ": " + repr(error)
                if new_rows:
                    for raw in new_rows:
                        raw["source"] = canonical_source(family)
                if not new_rows and not code.startswith("92"):
                    try:
                        alternate = fetch_eastmoney(code, name, start, end_text, max(1.0, args.timeout))
                        if alternate:
                            new_rows = alternate
                            for raw in new_rows:
                                raw["source"] = canonical_source("eastmoney")
                            existing = {}
                            family = "eastmoney"
                            fetch_error = None
                    except Exception as error:  # noqa: BLE001
                        fetch_error = (fetch_error + "; " if fetch_error else "") + "eastmoney: " + repr(error)
                for raw in new_rows:
                    row = normalize_record(raw, code, name)
                    if row and start <= str(row["date"]) <= end_text:
                        existing.setdefault(str(row["date"]), row)
                done = 1
                if args.sleep > 0:
                    time.sleep(args.sleep)
        elif should_fetch:
            state = "not_requested"
        if existing:
            write_stock(code, existing)
            month_bars = aggregate_months(existing)
            dates = sorted(existing)
            last_day = dates[-1]
            monthly_value = {
                "schema": "paper.a-share-2026-monthly.v1", "code": code, "name": name,
                "source": "本地真实日线聚合", "provider": family, "adjust": "none", "bars": month_bars,
                "firstDate": dates[0], "lastDate": dates[-1],
                "partialMonth": bool(dates[-1][:7] == end_text[:7]),
            }
            monthly_dir = DATA / "monthly"
            monthly_dir.mkdir(parents=True, exist_ok=True)
            atomic_text(monthly_dir / (code + ".json"), json.dumps(monthly_value, ensure_ascii=False, indent=2) + "\n")
            if last_day < end_text and state == "ready":
                state = "partial"
        else:
            month_bars, dates = [], []
            state = "failed" if fetch_error else ("not_requested" if should_fetch else "no_data")
        if fetch_error:
            state = "failed" if not existing else "partial"
            errors = 1
        item = {
            "code": code, "name": name, "state": state, "dailyBars": len(dates),
            "months": len(month_bars), "completedMonths": sum(bar["month"] < end_text[:7] for bar in month_bars),
            "firstDate": dates[0] if dates else None, "lastDate": dates[-1] if dates else None,
            "sources": sorted({str(row.get("source")) for row in existing.values()}),
            "provider": family,
            "currentMonthPartial": bool(dates and dates[-1][:7] == end_text[:7]),
            "error": fetch_error,
        }
        return index, item, attempts, done, errors

    workers = 1 if args.max_fetch else args.workers
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = [pool.submit(process_stock,index,stock) for index,stock in enumerate(stocks,start=1)]
        for future in as_completed(futures):
            index,item,tries,done,errors=future.result()
            attempted+=tries;completed+=done;failed+=errors
            if item is not None:
                records.append(item)
            processed=len(records)
            if processed == 1 or processed % 100 == 0 or processed == len(stocks):
                snapshot=sorted(records,key=lambda row:row["code"])
                latest=item or {}
                manifest = {
                    "schema": "paper.a-share-2026-universe.v1", "poolId": library.get("id"),
                    "poolVersion": library.get("version"), "start": start, "end": end_text,
                    "generatedAt": datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds"),
                    "requested": len(stocks), "processed": processed, "fetchAttempts": attempted,
                    "fetchCompleted": completed, "fetchFailed": failed,
                    "ready": sum(bool(row["dailyBars"]) for row in snapshot),
                    "stocks": snapshot,
                }
                save_manifest(manifest)
                print(f"[{processed}/{len(stocks)}] processed={processed} fetch={attempted} complete={completed} failed={failed} latest={latest.get('code','')} bars={latest.get('dailyBars',0)} months={latest.get('months',0)} state={latest.get('state','')}", flush=True)
    records.sort(key=lambda row:row["code"])
    final = {
        "schema": "paper.a-share-2026-universe.v1", "poolId": library.get("id"),
        "poolVersion": library.get("version"), "start": start, "end": end_text,
        "generatedAt": datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds"),
        "requested": len(stocks), "processed": len(records), "fetchAttempts": attempted,
        "fetchCompleted": completed, "fetchFailed": failed,
        "ready": sum(bool(row["dailyBars"]) for row in records),
        "monthlyBars": sum(int(row["months"]) for row in records),
        "partial": sum(row["state"] == "partial" for row in records),
        "missing": sum(not row["dailyBars"] for row in records),
        "stocks": records,
    }
    save_manifest(final)
    print(json.dumps({key: value for key, value in final.items() if key != "stocks"}, ensure_ascii=False, indent=2))
    return 0 if not args.max_fetch or completed <= attempted else 1


if __name__ == "__main__":
    raise SystemExit(main())
