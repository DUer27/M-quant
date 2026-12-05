#!/usr/bin/env python3
"""Conservatively fill missing real 2025 A-share daily bars in the local raw cache.

Existing rows are immutable. Tencent qfq rows are accepted only if every
overlapping OHLCV row matches the existing cache; otherwise that stock is
left untouched. The source does not provide amount/turnover for this endpoint,
so those fields remain blank on newly added rows.
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import os
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "outputs/sources/akshare/raw/a_share_daily"
LIBRARY = ROOT / "platform/quant-factor-platform/config/stock-library.json"
CALENDAR = ROOT / "outputs/live-market-data/calendar.json"
RUNTIME = ROOT / "outputs/live-market-data/a-share-2025-backfill"
SOURCE = "tencent.ifzq.fqkline"
PRICE_FIELDS = ("open", "close", "high", "low")
FIELDS = ("date", "code", "open", "close", "high", "low", "volume", "amount",
          "amplitude", "change_pct", "change_amount", "turnover", "security", "source", "adjust", "name")


class GapError(ValueError):
    pass


def json_read(path: Path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def normalize_code(value: object) -> str:
    code = str(value or "").strip()
    if not code.isdigit() or len(code) > 6:
        raise GapError(f"股票代码无效: {code}")
    return code.zfill(6)


def market_prefix(code: str) -> str:
    if code.startswith("6"):
        return "sh"
    if code.startswith(("0", "3")):
        return "sz"
    if code.startswith(("4", "8", "9")):
        return "bj"
    raise GapError(f"不支持的A股代码: {code}")


def security_code(code: str) -> str:
    return code + ({"sh": ".XSHG", "sz": ".XSHE", "bj": ".XBSE"}[market_prefix(code)])


def number(value: object, label: str, *, positive: bool = False) -> float:
    try:
        result = float(value)
    except (TypeError, ValueError):
        raise GapError(f"{label}不是数值") from None
    if not math.isfinite(result) or result < 0 or (positive and result <= 0):
        raise GapError(f"{label}超出有效范围")
    return result


def read_existing(path: Path, code: str) -> tuple[list[dict[str, str]], list[str]]:
    if not path.exists():
        return [], list(FIELDS)
    with path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        fields = list(reader.fieldnames or [])
        if not fields or not {"date", "open", "close", "high", "low", "volume"}.issubset(fields):
            raise GapError("本地CSV字段不完整，保留原文件")
        rows = []
        seen = set()
        for row in reader:
            if normalize_code(row.get("code") or code) != code:
                raise GapError("本地CSV含有其他股票代码，保留原文件")
            date = str(row.get("date") or "")[:10]
            if len(date) != 10 or date in seen:
                raise GapError("本地CSV日期无效或重复，保留原文件")
            seen.add(date)
            rows.append({key: str(value or "") for key, value in row.items() if key is not None})
    return rows, fields


def parse_tencent(code: str, name: str, body: bytes, *, start: str, end: str) -> list[dict[str, str]]:
    payload = json.loads(body.decode("utf-8-sig"))
    key = market_prefix(code) + code
    data = payload.get("data") or {}
    quote = data.get(key)
    if not isinstance(quote, dict):
        raise GapError("行情响应未对应到请求代码")
    bars = quote.get("qfqday")
    if bars is None:
        raise GapError("腾讯未提供前复权日K，保留原数据")
    output = []
    seen = set()
    for item in bars:
        if not isinstance(item, list) or len(item) < 6:
            continue
        date = str(item[0])[:10]
        if date < start or date > end:
            continue
        try:
            datetime.strptime(date, "%Y-%m-%d")
        except ValueError:
            raise GapError("来源日期格式无效") from None
        if date in seen:
            raise GapError("腾讯返回重复交易日期")
        seen.add(date)
        opened, close, high, low = [number(item[i], "OHLC", positive=True) for i in (1, 2, 3, 4)]
        volume = number(item[5], "成交量")
        if high + 1e-8 < max(opened, close, low) or low - 1e-8 > min(opened, close) or high < low:
            raise GapError("来源OHLC关系无效")
        output.append({
            "date": date, "code": code, "open": str(opened), "close": str(close),
            "high": str(high), "low": str(low), "volume": str(volume), "amount": "",
            "amplitude": "", "change_pct": "", "change_amount": "", "turnover": "",
            "security": security_code(code), "source": SOURCE, "adjust": "qfq", "name": name,
        })
    return sorted(output, key=lambda row: row["date"])


def fetch_rows(code: str, name: str, start: str, end: str, *, proxy: str | None, timeout: float) -> list[dict[str, str]]:
    param = f"{market_prefix(code)}{code},day,{start},{end},320,qfq"
    url = "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?" + urllib.parse.urlencode({"param": param})
    headers = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
               "Referer": "https://gu.qq.com/", "Accept": "application/json, text/plain, */*"}
    if proxy:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    else:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    request = urllib.request.Request(url, headers=headers)
    with opener.open(request, timeout=timeout) as response:
        if response.status != 200:
            raise GapError(f"行情源HTTP状态{response.status}")
        return parse_tencent(code, name, response.read(), start=start, end=end)


def fetch_worker(code: str, name: str, *, proxy: str | None, timeout: float,
                 old_rows: list[dict[str, str]], year_start: str, year_end: str) -> dict:
    year_rows = fetch_rows(code, name, year_start, year_end, proxy=proxy, timeout=timeout)
    if not year_rows:
        return {"code": code, "name": name, "state": "no_source_rows", "rows": [], "added": 0,
                "reason": "腾讯前复权接口未返回2025日K；保留本地缓存"}
    existing_by_date = {r["date"]: r for r in old_rows}
    overlap_dates = sorted(set(existing_by_date).intersection(r["date"] for r in year_rows))
    validation_dates = overlap_dates
    validation_basis = "2025_overlap"
    if not validation_dates and old_rows:
        # When this cache has only post-2025 rows, compare Tencent on that later
        # overlapping period before mixing its 2025 bars into the same file.
        probe = fetch_rows(code, name, "2026-01-01", "2026-12-03", proxy=proxy, timeout=timeout)
        current = {r["date"]: r for r in old_rows if "2026-01-01" <= r.get("date", "") <= "2026-12-03"}
        later = {r["date"]: r for r in probe}
        validation_dates = sorted(set(current).intersection(later))
        validation_basis = "2026_overlap"
        if not validation_dates:
            return {"code": code, "name": name, "state": "unverified_basis", "rows": [], "added": 0,
                    "reason": "没有可用于核对复权口径的重叠日期；保留本地缓存"}
        compare = [(current[d], later[d]) for d in validation_dates]
    else:
        compare = [(existing_by_date[d], next(r for r in year_rows if r["date"] == d)) for d in validation_dates]
    mismatches = []
    for old, new in compare:
        for field in PRICE_FIELDS:
            try:
                if abs(number(old.get(field), field, positive=True) - number(new.get(field), field, positive=True)) > 0.011:
                    mismatches.append((old.get("date"), field))
                    break
            except GapError:
                mismatches.append((old.get("date"), field))
                break
        if mismatches:
            continue
        try:
            if abs(number(old.get("volume"), "本地成交量") - number(new.get("volume"), "来源成交量")) > 1.01:
                mismatches.append((old.get("date"), "volume"))
        except GapError:
            mismatches.append((old.get("date"), "volume"))
    if mismatches:
        return {"code": code, "name": name, "state": "basis_mismatch", "rows": [], "added": 0,
                "reason": f"{validation_basis}重叠行情不一致（{len(mismatches)}处）；保留原缓存"}
    if old_rows and not validation_dates:
        return {"code": code, "name": name, "state": "unverified_basis", "rows": [], "added": 0,
                "reason": "本地文件与来源无可验证重叠日期；保留原缓存"}
    missing = [row for row in year_rows if row["date"] not in existing_by_date]
    return {"code": code, "name": name, "state": "verified_ready", "rows": missing, "added": len(missing),
            "reason": "" if missing else "2025来源行情完整；无缺失日期",
            "validation_basis": validation_basis, "verified_overlap": len(validation_dates)}


def atomic_csv(path: Path, rows: list[dict[str, str]], fields: list[str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + f".{os.getpid()}.tmp")
    try:
        with temp.open("w", encoding="utf-8-sig", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=fields, extrasaction="ignore", lineterminator="\n")
            writer.writeheader()
            for row in rows:
                writer.writerow({field: row.get(field, "") for field in fields})
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def expected_trading_dates() -> set[str]:
    calendar = json_read(CALENDAR)
    return {date for date in calendar.get("dates", []) if date.startswith("2025-")}


def load_targets() -> tuple[dict[str, str], dict[str, Path], dict[str, set[str]]]:
    library = json_read(LIBRARY)
    names = {normalize_code(stock["code"]): str(stock.get("name") or stock["code"]) for stock in library.get("stocks", [])}
    files = {path.stem: path for path in RAW.glob("*.csv") if path.stem.isdigit() and len(path.stem) == 6}
    dates_by_code = {}
    for code, path in files.items():
        with path.open("r", encoding="utf-8-sig", newline="") as handle:
            reader = csv.DictReader(handle)
            dates_by_code[code] = {r["date"] for r in reader if r.get("date", "").startswith("2025-")}
            if code not in names:
                handle.seek(0)
                reader = csv.DictReader(handle)
                first = next(reader, {})
                names[code] = str(first.get("name") or code)
    for code in names:
        if code not in files:
            dates_by_code[code] = set()
    return names, files, dates_by_code


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="Write only verified missing rows; default is a read-only dry run")
    parser.add_argument("--max-fetch", type=int, default=0, help="Limit the first N incomplete stock requests")
    parser.add_argument("--workers", type=int, default=2, help="Concurrent source requests (1-4)")
    parser.add_argument("--timeout", type=float, default=10.0)
    parser.add_argument("--proxy", default=os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy"), help="Optional HTTPS proxy URL")
    parser.add_argument("--end", default="2025-12-31")
    args = parser.parse_args()
    if not 1 <= args.workers <= 4 or not 1 <= args.timeout <= 60 or args.end != "2025-12-31":
        parser.error("workers须为1—4，timeout须为1—60秒；本轮固定截止2025-12-31")
    expected = expected_trading_dates()
    names, files, dates_by_code = load_targets()
    candidates = sorted(code for code, dates in dates_by_code.items() if len(dates) < len(expected))
    if args.max_fetch:
        candidates = candidates[:args.max_fetch]
    print(json.dumps({"stage": "start", "mode": "apply" if args.apply else "dry_run", "calendar_trading_days": len(expected),
                      "stocks_scanned": len(dates_by_code), "stocks_needing_source_check": len(candidates),
                      "proxy_configured": bool(args.proxy), "workers": args.workers}, ensure_ascii=True), flush=True)
    results = []
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        futures = {pool.submit(fetch_worker, code, names[code], proxy=args.proxy, timeout=args.timeout,
                               old_rows=read_existing(files[code], code)[0] if code in files else [],
                               year_start="2025-01-01", year_end="2025-12-31"): code for code in candidates}
        done = 0
        for future in as_completed(futures):
            code = futures[future]
            try:
                report = future.result()
            except Exception as error:  # Preserve every existing cache on any source or parse error.
                report = {"code": code, "name": names[code], "state": "fetch_error", "rows": [], "added": 0,
                          "reason": type(error).__name__ + ": " + str(error)[:240]}
            if args.apply and report.get("added"):
                old, fields = read_existing(files[code], code) if code in files else ([], list(FIELDS))
                by_date = {row["date"]: row for row in old}
                by_date.update({row["date"]: row for row in report["rows"]})
                merged = [by_date[date] for date in sorted(by_date)]
                path = files.get(code, RAW / (code + ".csv"))
                atomic_csv(path, merged, list(dict.fromkeys(fields + list(FIELDS))))
                files[code] = path
            report.pop("rows", None)
            results.append(report)
            done += 1
            if done == 1 or done % 50 == 0 or done == len(candidates):
                print(json.dumps({"stage": "progress", "completed": done, "total": len(candidates), "last": report}, ensure_ascii=True), flush=True)

    states = {}
    for row in results:
        states[row["state"]] = states.get(row["state"], 0) + 1
    report = {"schema": "mquant.a-share-2025-backfill.v1", "created_at": datetime.now().astimezone().isoformat(),
              "mode": "apply" if args.apply else "dry_run", "start": "2025-01-01", "end": args.end,
              "calendar_trading_days": len(expected), "stocks_scanned": len(dates_by_code), "stocks_checked": len(results),
              "accepted_stocks": states.get("verified_ready", 0), "states": states,
              "bars_added": sum(int(row.get("added", 0)) for row in results) if args.apply else 0,
              "verified_available_bars": sum(int(row.get("added", 0)) for row in results),
              "amount_unknown_on_new_rows": True,
              "policy": "Preserve existing bars; add only real Tencent qfq rows after overlapping OHLCV matches. Unknown amount/turnover remain blank. Never synthesize suspended or pre-listing bars.",
              "stocks": results}
    RUNTIME.mkdir(parents=True, exist_ok=True)
    path = RUNTIME / ("latest.json" if args.apply else "latest-dry-run.json")
    path.write_text(json.dumps(report, ensure_ascii=True, indent=2) + "\n", encoding="utf-8")
    summary = {key: value for key, value in report.items() if key != "stocks"}
    print(json.dumps(summary, ensure_ascii=True, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
