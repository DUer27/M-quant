"""Audit Sina's explicit pv/pa fields, then backfill a separate 2026 sidecar.

No forward fill, no inferred zeros, no edits to daily OHLCV or daily totals.
The 10-stock gate must pass before the 50/500/full-library batches start.
"""
from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import json
import math
import os
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import requests
from akshare.utils import jsonish

TZ = timezone(timedelta(hours=8))
SOURCE = "sina.KC_MarketDataService.getKLineData"
PILOT = ["688981", "688012", "688256", "688111", "688008",
         "300750", "300059", "300015", "300124", "300014"]


def atomic(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False), encoding="utf-8")
    os.replace(temporary, path)


def number(value):
    if value is None or isinstance(value, bool) or str(value).strip() == "":
        raise ValueError("Missing numeric field")
    result = float(value)
    if not math.isfinite(result) or result < 0:
        raise ValueError("Invalid nonnegative field")
    return result


def symbol(code):
    if len(code) != 6 or not code.isascii() or not code.isdigit():
        raise ValueError("Invalid stock code")
    if code.startswith("6"):
        return "sh" + code
    if code.startswith(("0", "3")):
        return "sz" + code
    if code.startswith(("4", "8", "9")):
        return "bj" + code
    raise ValueError("Unknown exchange")


def parse_payload(text):
    start, end = text.find("["), text.rfind("]")
    if start < 0 or end < start or len(text) > 8_000_000:
        raise ValueError("Missing or oversized K-line array")
    rows = jsonish.loads(text[start:end + 1])
    if not isinstance(rows, list) or not rows or len(rows) > 20000 or any(not isinstance(row, dict) for row in rows):
        raise ValueError("Empty or malformed history")
    return rows


def normalize(rows, code, asof, local=None, calendar=None):
    symbol(code)
    local = local or {}
    result, missing, rejected, source_dates, seen = [], [], [], [], set()
    comparison = {"matched_closes": 0, "conflicting_closes": 0, "matched_volumes": 0, "different_volumes": 0}
    for raw in rows:
        day = raw.get("d")
        if not isinstance(day, str) or date.fromisoformat(day).isoformat() != day:
            raise ValueError("Invalid source date")
        if day in seen:
            raise ValueError("Duplicate source date")
        seen.add(day)
        if day < "2026-01-01" or day > asof:
            continue
        if calendar is not None and day not in calendar:
            rejected.append({"date": day, "reason": "not_in_trading_calendar"})
            continue
        source_dates.append(day)
        if raw.get("pv") is None or raw.get("pa") is None or str(raw.get("pv")).strip() == "" or str(raw.get("pa")).strip() == "":
            missing.append(day)
            continue
        try:
            volume, amount, close, regular = (number(raw.get(k)) for k in ("pv", "pa", "c", "v"))
            if close <= 0 or not volume.is_integer() or (volume == 0) != (amount == 0):
                raise ValueError("Invalid shares/amount pair")
            if abs(volume * close - amount) > 1.01:
                raise ValueError("After-hours amount differs from shares times raw close")
            other = local.get(day)
            if other:
                if abs(number(other["close"]) - close) > .011:
                    comparison["conflicting_closes"] += 1
                    raise ValueError("Local unadjusted close conflicts with source")
                comparison["matched_closes"] += 1
                comparison["matched_volumes" if abs(number(other["volume"]) - regular) <= 1.01 else "different_volumes"] += 1
            result.append({"date": day, "volume_shares": int(volume), "amount_yuan": amount,
                           "unadjusted_close": close, "ordinary_volume_shares": regular})
        except (ValueError, TypeError, KeyError) as exc:
            rejected.append({"date": day, "reason": str(exc)})
    result.sort(key=lambda row: row["date"])
    source_dates.sort()
    known = {row["date"] for row in result}
    expected = sorted(day for day in local if "2026-01-01" <= day <= asof)
    return {"rows": result, "source_dates": source_dates, "missing_dates": sorted(missing), "rejected": rejected,
            "coverage": {"known": len(result), "positive": sum(row["volume_shares"] > 0 for row in result),
                         "zero": sum(row["volume_shares"] == 0 for row in result), "source_dates": len(source_dates),
                         "local_dates": len(expected), "local_missing_dates": [day for day in expected if day not in known],
                         "first_date": result[0]["date"] if result else None, "last_date": result[-1]["date"] if result else None},
            "comparison": comparison}


def pilot_pass(records):
    by_code = {record["code"]: record for record in records}
    return all(code in by_code and by_code[code].get("status") == "ok" and
               by_code[code]["coverage"]["positive"] > 0 and
               by_code[code]["coverage"]["known"] >= 200 and
               len(by_code[code]["coverage"]["local_missing_dates"]) <= 2 and
               not by_code[code]["rejected"] for code in PILOT)


class Runner:
    def __init__(self, root, asof, interval=.4, workers=2):
        self.root, self.asof = Path(root).resolve(), asof
        self.runtime = Path(os.environ.get("M_QUANT_MARKET_DATA_DIR") or self.root / "outputs/live-market-data")
        self.directory = self.runtime / "after-hours/2026"
        self.directory.mkdir(parents=True, exist_ok=True)
        self.calendar = set(json.loads((self.runtime / "calendar.json").read_text(encoding="utf-8-sig"))["dates"])
        if asof not in self.calendar:
            raise ValueError("As-of must be a known trading date")
        self.stocks = json.loads((self.root / "platform/quant-factor-platform/config/stock-library.json").read_text(encoding="utf-8-sig"))["stocks"]
        self.interval, self.workers = interval, workers
        self.lock, self.stop, self.thread = threading.Lock(), threading.Event(), threading.local()
        self.next_request, self.failures = 0., 0
        self.records, self.started = {}, datetime.now(TZ).isoformat()
        self.run_id = datetime.now(TZ).strftime("%Y%m%dT%H%M%S") + "-" + uuid.uuid4().hex[:6]

    def fetch(self, code):
        if self.stop.is_set():
            return {"code": code, "status": "deferred", "error": "circuit_open"}
        path = self.directory / (code + ".json")
        if path.exists():
            try:
                saved = json.loads(path.read_text(encoding="utf-8"))
                if saved.get("schema") == "mquant.after-hours.v1" and saved.get("source") == SOURCE and saved.get("as_of") == self.asof and saved.get("code") == code:
                    return saved
            except (ValueError, OSError) as exc:
                return {"code": code, "status": "failed", "error": "Existing sidecar requires review: " + str(exc)}
        market = symbol(code)
        url = f"https://quotes.sina.cn/cn/api/jsonp.php/var%20_{market}{self.asof.replace('-', '_')}=/KC_MarketDataService.getKLineData?symbol={market}"
        try:
            if not hasattr(self.thread, "session"):
                self.thread.session = requests.Session()
                self.thread.session.headers.update({"User-Agent": "Mozilla/5.0", "Referer": "https://finance.sina.com.cn/"})
            response = None
            for attempt in range(2):
                with self.lock:
                    delay = max(0, self.next_request - time.monotonic())
                    if delay:
                        time.sleep(delay)
                    self.next_request = time.monotonic() + self.interval
                if self.stop.is_set():
                    return {"code": code, "status": "deferred", "error": "circuit_open"}
                try:
                    response = self.thread.session.get(url, timeout=(5, 15))
                    if response.status_code in (403, 429):
                        self.stop.set()
                    response.raise_for_status()
                    break
                except requests.RequestException:
                    if self.stop.is_set() or attempt:
                        raise
                    time.sleep(1)
            raw_bytes = response.content
            digest = hashlib.sha256(raw_bytes).hexdigest()
            raw_path = self.directory / "raw" / (code + "." + digest[:16] + ".json.gz")
            raw_path.parent.mkdir(exist_ok=True)
            if not raw_path.exists():
                temporary_raw = raw_path.with_name(raw_path.name + "." + uuid.uuid4().hex + ".tmp")
                temporary_raw.write_bytes(gzip.compress(raw_bytes))
                os.replace(temporary_raw, raw_path)
            elif hashlib.sha256(gzip.decompress(raw_path.read_bytes())).hexdigest() != digest:
                raise ValueError("Existing original-response evidence is corrupt")
            local_path = self.runtime / "paper-universe/2026-daily-raw" / (code + ".csv")
            local = {}
            if local_path.exists():
                with local_path.open(encoding="utf-8-sig", newline="") as handle:
                    local = {row["date"]: row for row in csv.DictReader(handle)}
            result = normalize(parse_payload(response.text), code, self.asof, local, self.calendar)
            saved = {"schema": "mquant.after-hours.v1", "code": code, "year": 2026, "as_of": self.asof,
                     "source": SOURCE, "url": url, "received_at": datetime.now(TZ).isoformat(),
                     "raw_sha256": digest, "raw_file": str(raw_path.relative_to(self.directory)),
                     "volume_unit": "shares", "amount_unit": "yuan", "adjust": "none", "status": "ok",
                     **result}
            if path.exists():
                previous = json.loads(path.read_text(encoding="utf-8"))
                old_rows = {row["date"]: row for row in previous.get("rows", [])}
                new_rows = {row["date"]: row for row in saved["rows"]}
                if any(new_rows.get(day) != row for day, row in old_rows.items()):
                    raise ValueError("Previous accepted after-hours data changed; manual review required")
            atomic(path, saved)
            with self.lock:
                self.failures = 0
            return saved
        except Exception as exc:
            with self.lock:
                self.failures += 1
                if self.failures >= 5:
                    self.stop.set()
            return {"code": code, "status": "failed", "error": str(exc)}

    def report(self, stage, state="running"):
        values = list(self.records.values())
        ok = [record for record in values if record["status"] == "ok"]
        report = {"schema": "mquant.after-hours-backfill.v1", "run_id": self.run_id, "started_at": self.started,
                  "updated_at": datetime.now(TZ).isoformat(), "as_of": self.asof, "stage": stage, "state": state,
                  "target_stocks": len(self.stocks), "processed": len(values), "ok": len(ok),
                  "stocks_with_fields": sum(record["coverage"]["known"] > 0 for record in ok),
                  "known_rows": sum(record["coverage"]["known"] for record in ok),
                  "positive_rows": sum(record["coverage"]["positive"] for record in ok),
                  "zero_rows": sum(record["coverage"]["zero"] for record in ok),
                  "missing_source_rows": sum(len(record["missing_dates"]) for record in ok),
                  "rejected_rows": sum(len(record["rejected"]) for record in ok),
                  "failed": [{"code": r["code"], "error": r.get("error")} for r in values if r["status"] != "ok"],
                  "unrequested": len(self.stocks) - len(values), "pilot_passed": pilot_pass(values),
                  "policy": "explicit pv/pa only; null preserved; never add into daily totals; no minute/trading eligibility"}
        atomic(self.directory / "progress.json", report)
        return report

    def batch(self, codes, stage):
        with ThreadPoolExecutor(max_workers=self.workers) as pool:
            # Bound queued requests so a circuit break leaves a truthful unrequested count.
            for offset in range(0, len(codes), 50):
                if self.stop.is_set():
                    break
                futures = [pool.submit(self.fetch, code) for code in codes[offset:offset + 50]]
                for future in as_completed(futures):
                    result = future.result()
                    self.records[result["code"]] = result
                    if len(self.records) % 25 == 0:
                        report = self.report(stage)
                        print(json.dumps({k: report[k] for k in ("stage", "processed", "ok", "known_rows", "rejected_rows")}), flush=True)
        self.report(stage)

    def run(self, limit=0):
        self.batch(PILOT, "pilot-10")
        pilot = self.report("pilot-10", "pilot_passed" if pilot_pass(list(self.records.values())) else "pilot_failed")
        atomic(self.directory / "pilot.json", {**pilot, "records": list(self.records.values())})
        print(json.dumps({"pilot_passed": pilot["pilot_passed"], "known_rows": pilot["known_rows"]}), flush=True)
        if not pilot["pilot_passed"] or limit == 10:
            return pilot
        remaining = [stock["code"] for stock in self.stocks if stock["code"] not in PILOT]
        if limit:
            remaining = remaining[:max(0, limit - 10)]
        offset = 0
        for boundary, name in ((40, "expand-50"), (490, "expand-500"), (len(remaining), "full-library")):
            end = min(boundary, len(remaining))
            if end > offset and not self.stop.is_set():
                self.batch(remaining[offset:end], name)
                offset = end
                if any(record["status"] != "ok" for record in self.records.values()) and sum(record["status"] == "ok" for record in self.records.values()) / len(self.records) < .95:
                    self.stop.set()
        report = self.report("finished", "stopped_for_review" if self.stop.is_set() else "completed")
        atomic(self.directory / ("report-" + self.run_id + ".json"), report)
        print(json.dumps(report, ensure_ascii=False), flush=True)
        return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=str(Path(__file__).resolve().parents[1]))
    parser.add_argument("--asof", default="2026-12-04")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--workers", type=int, choices=(1, 2), default=2)
    parser.add_argument("--interval", type=float, default=.4)
    args = parser.parse_args()
    if args.interval < .25 or args.limit and args.limit < 10 or args.asof >= datetime.now(TZ).date().isoformat():
        parser.error("Use interval >= .25, limit >= 10, and a completed trading date")
    receipt = Runner(args.root, args.asof, args.interval, args.workers).run(args.limit)
    if not receipt["pilot_passed"] or receipt["state"] in ("stopped_for_review", "pilot_failed"):
        raise SystemExit(1)
