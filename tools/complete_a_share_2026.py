"""Complete real 2026 daily bars and rebuild monthly files; never synthesize gaps.

Fetch the installed AKShare Tencent adapter's raw daily endpoint once per stock.
Retain the provider's extra historical rows in a separate unadjusted archive.
Existing annual bars remain immutable; conflicts are quarantined, not overwritten.
"""
from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import io
import json
import math
import os
import threading
import time
import uuid
import zipfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path

import requests

from backfill_after_hours import TZ, atomic, parse_payload, symbol
from prepare_paper_2026_universe import aggregate_months

SOURCE = "tencent.ifzq.kline.raw"
FIELDS = ["date", "code", "name", "open", "high", "low", "close", "volume", "volume_unit",
          "amount", "turnover_rate_pct", "source", "adjust"]
PILOT = ["000001", "000002", "600519", "600000", "300750", "300059", "688981", "688012", "920025", "920599"]


def num(value, positive=False):
    if value is None or isinstance(value, bool) or str(value).strip() == "":
        raise ValueError("Missing number")
    result = float(value)
    if not math.isfinite(result) or result < 0 or positive and result <= 0:
        raise ValueError("Invalid number")
    return result


def optional(value):
    return None if value is None or str(value).strip() == "" else num(value)


def csv_read(path):
    if not path.exists():
        return []
    with path.open(encoding="utf-8-sig", newline="") as handle:
        return list(csv.DictReader(handle))


def csv_bytes(rows):
    output = io.StringIO(newline="")
    writer = csv.DictWriter(output, fieldnames=FIELDS, extrasaction="ignore", lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return output.getvalue().encode("utf-8")


def write_bytes(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
    temporary.write_bytes(data)
    os.replace(temporary, path)


def parse_tencent(text, code, name, asof, calendar):
    key = symbol(code)
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end < start or len(text) > 4_000_000:
        raise ValueError("Missing/oversized daily response")
    payload = json.loads(text[start:end + 1])
    block = payload.get("data", {}).get(key)
    if not isinstance(block, dict) or not isinstance(block.get("day"), list) or not block["day"]:
        raise ValueError("No unadjusted day series for requested code")
    if len(block["day"]) > 640:
        raise ValueError("Provider exceeded page limit")
    multiplier = 1 if code.startswith(("688", "689")) else 100
    rows, seen = [], set()
    for item in block["day"]:
        if not isinstance(item, list) or len(item) < 9:
            raise ValueError("Malformed day row")
        day = item[0]
        if not isinstance(day, str) or date.fromisoformat(day).isoformat() != day or day in seen:
            raise ValueError("Invalid/duplicate date")
        seen.add(day)
        if day > asof:
            raise ValueError("Unclosed/future bar returned")
        if day not in calendar:
            raise ValueError("Date outside saved trading calendar")
        o, c, h, l = (num(value, True) for value in item[1:5])
        num(item[5])
        shares = Decimal(str(item[5])) * multiplier
        if shares != shares.to_integral_value():
            raise ValueError("Volume is not integer shares")
        volume, turnover, amount = int(shares), num(item[7]), num(item[8]) * 10000
        if h < max(o, c, l) - 1e-8 or l > min(o, c) + 1e-8:
            raise ValueError("OHLC out of range")
        if volume and not l * .2 <= amount / volume <= h * 5:
            raise ValueError("Amount/volume suggests inconsistent units")
        rows.append({"date": day, "code": code, "name": name, "open": o, "high": h, "low": l, "close": c,
                     "volume": volume, "volume_unit": "shares", "amount": amount,
                     "turnover_rate_pct": turnover, "source": SOURCE, "adjust": "none",
                     "amount_volume_review": bool(volume and not l * .98 <= amount / volume <= h * 1.02)})
    return sorted(rows, key=lambda row: row["date"])


def same_bar(old, new):
    multiplier = 1 if str(old.get("volume_unit", "shares")).lower() in ("share", "shares") else 100
    return all(abs(num(old[key], True) - new[key]) <= .011 for key in ("open", "high", "low", "close")) and abs(num(old["volume"]) * multiplier - new["volume"]) <= 101


def independent_gaps(receipt, directory, dates, asof):
    missing = {day for day in receipt.get("source_dates", []) if "2026-01-01" <= day <= asof} - set(dates)
    if not missing:
        return [], []
    raw_path = (directory / receipt["raw_file"]).resolve()
    if directory.resolve() not in raw_path.parents:
        raise ValueError("Invalid independent source evidence path")
    raw = gzip.decompress(raw_path.read_bytes())
    if hashlib.sha256(raw).hexdigest() != receipt["raw_sha256"]:
        raise ValueError("Independent source SHA256 mismatch")
    records = {row["d"]: row for row in parse_payload(raw.decode("utf-8"))}
    zero = sorted(day for day in missing if day in records and num(records[day].get("v")) == 0)
    return sorted(missing - set(zero)), zero


def merge_annual(old, fresh, code, asof):
    incoming = {row["date"]: row for row in fresh if "2026-01-01" <= row["date"] <= asof}
    if not incoming:
        raise ValueError("Provider has no 2026 daily bars")
    result, seen = [], set()
    counts = {"added": 0, "amount_filled": 0, "turnover_filled": 0}
    for row in old:
        day = row.get("date", "")
        if date.fromisoformat(day).isoformat() != day or day in seen or not "2026-01-01" <= day <= asof:
            raise ValueError("Existing annual dates invalid")
        if row.get("code") != code or row.get("adjust") != "none" or row.get("source") != SOURCE:
            raise ValueError("Existing annual source/code/basis differs")
        seen.add(day)
        other = incoming.get(day)
        if other and not same_bar(row, other):
            raise ValueError("Existing daily OHLCV conflict on " + day)
        enriched = dict(row)
        if other:
            for key, counter in (("amount", "amount_filled"), ("turnover_rate_pct", "turnover_filled")):
                if optional(enriched.get(key)) is None:
                    enriched[key] = other[key]
                    counts[counter] += 1
        result.append(enriched)
    for day, row in incoming.items():
        if day not in seen:
            result.append(row)
            counts["added"] += 1
    return sorted(result, key=lambda row: row["date"]), counts


class Runner:
    def __init__(self, root, asof, interval=.3):
        self.root = Path(root).resolve()
        self.runtime = Path(os.environ.get("M_QUANT_MARKET_DATA_DIR") or self.root / "outputs/live-market-data")
        self.annual = self.runtime / "paper-universe/2026-daily-raw"
        self.directory = self.runtime / "a-share-2026-completion"
        self.directory.mkdir(parents=True, exist_ok=True)
        self.asof, self.interval = asof, interval
        self.calendar = set(json.loads((self.runtime / "calendar.json").read_text(encoding="utf-8-sig"))["dates"])
        if asof not in self.calendar:
            raise ValueError("Target is not a known trading date")
        self.library = json.loads((self.root / "platform/quant-factor-platform/config/stock-library.json").read_text(encoding="utf-8-sig"))
        self.stocks = {row["code"]: row for row in self.library["stocks"]}
        self.lock, self.thread, self.stop = threading.Lock(), threading.local(), threading.Event()
        self.next_request, self.failures = 0., 0
        self.started = datetime.now(TZ).isoformat()
        self.run_id = datetime.now(TZ).strftime("%Y%m%dT%H%M%S") + "-" + uuid.uuid4().hex[:6]
        self.results = {}

    def backup(self, codes):
        path = self.directory / ("originals-" + self.run_id + ".zip")
        with zipfile.ZipFile(path, "x", compression=zipfile.ZIP_DEFLATED) as archive:
            for code in codes:
                for relative in (code + ".csv", "monthly/" + code + ".json"):
                    source = self.annual / relative
                    if source.exists():
                        archive.write(source, relative)
            if (self.annual / "manifest.json").exists():
                archive.write(self.annual / "manifest.json", "manifest.json")
        return path.name

    def fetch(self, code):
        name = self.stocks[code]["name"]
        cache = self.directory / "raw" / (code + "-" + self.asof + ".json.gz")
        cache.parent.mkdir(exist_ok=True)
        if cache.exists():
            return parse_tencent(gzip.decompress(cache.read_bytes()).decode("utf-8"), code, name, self.asof, self.calendar)
        if self.stop.is_set():
            raise ValueError("Requests stopped by circuit breaker; can resume later")
        if not hasattr(self.thread, "session"):
            self.thread.session = requests.Session()
            self.thread.session.headers.update({"User-Agent": "Mozilla/5.0", "Referer": "https://gu.qq.com/"})
        for attempt in range(2):
            with self.lock:
                delay = max(0, self.next_request - time.monotonic())
                if delay:
                    time.sleep(delay)
                self.next_request = time.monotonic() + self.interval
            if self.stop.is_set():
                raise ValueError("Requests stopped by circuit breaker")
            try:
                response = self.thread.session.get("https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get",
                    params={"_var": "kline_day2026", "param": f"{symbol(code)},day,2026-01-01,{self.asof},640,", "r": "0.8205512681390605"}, timeout=(5, 20))
                if response.status_code in (403, 429):
                    self.stop.set()
                response.raise_for_status()
                rows = parse_tencent(response.text, code, name, self.asof, self.calendar)
                write_bytes(cache, gzip.compress(response.text.encode("utf-8")))
                return rows
            except requests.RequestException:
                if attempt or self.stop.is_set():
                    raise
                time.sleep(1)

    def process(self, code):
        try:
            stock = self.stocks[code]
            fresh = self.fetch(code)
            path = self.annual / (code + ".csv")
            before = path.read_bytes() if path.exists() else None
            old = csv_read(path)
            merged, counts = merge_annual(old, fresh, code, self.asof)
            evidence = self.runtime / "after-hours/2026" / (code + ".json")
            if evidence.exists():
                saved = json.loads(evidence.read_text(encoding="utf-8"))
                if saved.get("code") != code:
                    raise ValueError("Independent source code mismatch")
                missing, placeholders = independent_gaps(saved, evidence.parent, {row["date"] for row in merged}, self.asof)
                if missing:
                    raise ValueError("Dates present in independent source are still missing: " + ",".join(sorted(missing)[:5]))
            else:
                placeholders = []
            if before is not None and path.read_bytes() != before:
                raise ValueError("Annual cache changed concurrently; write refused")
            # Archive and annual view keep the same unadjusted provider, never qfq/none splicing.
            archive = self.runtime / "history-archive/daily/tencent-none" / (code + ".csv")
            prior_archive = csv_read(archive)
            archive_map = {row["date"]: row for row in prior_archive}
            for row in fresh:
                if row["date"] in archive_map and not same_bar(archive_map[row["date"]], row):
                    raise ValueError("Existing independent history conflicts with fresh raw series")
                archive_map.setdefault(row["date"], dict(row, source="tencent.history.raw"))
            write_bytes(archive, csv_bytes([archive_map[day] for day in sorted(archive_map)]))
            write_bytes(path, csv_bytes(merged))
            bars = aggregate_months({row["date"]: row for row in merged})
            atomic(self.annual / "monthly" / (code + ".json"), {"schema": "paper.a-share-2026-monthly.v1", "code": code, "name": stock["name"],
                "source": "本地真实日线聚合", "provider": "tencent", "adjust": "none", "bars": bars,
                "firstDate": merged[0]["date"], "lastDate": merged[-1]["date"], "partialMonth": merged[-1]["date"][:7] == self.asof[:7]})
            with self.lock:
                self.failures = 0
            return {"code": code, "name": stock["name"], "state": "ready" if merged[-1]["date"] == self.asof else "source_ended_earlier",
                "dailyBars": len(merged), "months": len(bars), "completedMonths": sum(bar["month"] < self.asof[:7] for bar in bars),
                "firstDate": merged[0]["date"], "lastDate": merged[-1]["date"], "sources": [SOURCE], "provider": "tencent",
                "currentMonthPartial": merged[-1]["date"][:7] == self.asof[:7], "error": None, **counts,
                "amountVolumeReviewDates": [row["date"] for row in fresh if row["date"].startswith("2026-") and row.get("amount_volume_review")],
                "zeroVolumePlaceholderDates": placeholders,
                "archiveBars": len(archive_map), "sourceRawSha256": hashlib.sha256(gzip.decompress((self.directory / "raw" / (code + "-" + self.asof + ".json.gz")).read_bytes())).hexdigest()}
        except Exception as exc:
            with self.lock:
                self.failures += 1
                if self.failures >= 5:
                    self.stop.set()
            return {"code": code, "state": "failed", "error": str(exc)}

    def save(self, state):
        records = list(self.results.values())
        ok = [row for row in records if row["state"] != "failed"]
        report = {"schema": "mquant.a-share-2026-completion.v1", "runId": self.run_id, "startedAt": self.started,
            "updatedAt": datetime.now(TZ).isoformat(), "targetDate": self.asof, "state": state, "requested": len(self.stocks),
            "processed": len(records), "ok": len(ok), "latest": sum(row["lastDate"] == self.asof for row in ok),
            "addedBars": sum(row["added"] for row in ok), "amountFilled": sum(row["amount_filled"] for row in ok),
            "turnoverFilled": sum(row["turnover_filled"] for row in ok), "dailyBars": sum(row["dailyBars"] for row in ok),
            "earlierSourceEnd": [{"code": row["code"], "lastDate": row["lastDate"]} for row in ok if row["lastDate"] < self.asof],
            "failed": [row for row in records if row["state"] == "failed"], "notRequested": len(self.stocks) - len(records), "backup": self.backup_name}
        atomic(self.directory / "progress.json", report)
        return report

    def run(self, limit=0):
        codes = list(dict.fromkeys(PILOT + list(self.stocks)))
        if limit:
            codes = codes[:limit]
        self.backup_name = self.backup(codes)
        prior_manifest = json.loads((self.annual / "manifest.json").read_text(encoding="utf-8-sig"))
        self.save("pilot")
        with ThreadPoolExecutor(max_workers=2) as pool:
            for result in pool.map(self.process, codes[:10]):
                self.results[result["code"]] = result
        report = self.save("running")
        print(json.dumps({key: report[key] for key in ("processed", "ok", "latest", "addedBars", "failed")}), flush=True)
        if self.stop.is_set() or report["failed"]:
            return self.save("stopped_for_review")
        remaining = codes[10:]
        for offset in range(0, len(remaining), 50):
            if self.stop.is_set():
                break
            with ThreadPoolExecutor(max_workers=2) as pool:
                for result in pool.map(self.process, remaining[offset:offset + 50]):
                    self.results[result["code"]] = result
            report = self.save("running")
            print(json.dumps({key: report[key] for key in ("processed", "ok", "latest", "addedBars", "failed")}), flush=True)
        old_records = {row["code"]: row for row in prior_manifest["stocks"]}
        for code, row in self.results.items():
            if row["state"] != "failed":
                old_records[code] = {key: value for key, value in row.items() if key not in ("added", "amount_filled", "turnover_filled", "archiveBars", "sourceRawSha256")}
                if old_records[code]["state"] == "source_ended_earlier":
                    old_records[code]["state"] = "partial"
        values = sorted(old_records.values(), key=lambda row: row["code"])
        atomic(self.annual / "manifest.json", {**prior_manifest, "end": self.asof, "generatedAt": datetime.now(TZ).isoformat(),
            "stocks": values, "processed": len(values), "ready": sum(row["dailyBars"] > 0 for row in values),
            "monthlyBars": sum(row["months"] for row in values), "partial": sum(row["lastDate"] < self.asof for row in values),
            "missing": sum(not row["dailyBars"] for row in values), "completionRun": self.run_id})
        report = self.save("stopped_for_review" if self.stop.is_set() else "completed")
        atomic(self.directory / ("report-" + self.run_id + ".json"), {**report, "records": list(self.results.values())})
        print(json.dumps(report), flush=True)
        return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=str(Path(__file__).resolve().parents[1]))
    parser.add_argument("--asof", default="2026-12-04")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--interval", type=float, default=.3)
    args = parser.parse_args()
    if args.interval < .25 or args.limit and args.limit < 10 or args.asof >= datetime.now(TZ).date().isoformat():
        parser.error("Require interval >= .25, limit >= 10, and a completed target date")
    result = Runner(args.root, args.asof, args.interval).run(args.limit)
    if result["state"] != "completed" or result["failed"]:
        raise SystemExit(1)
