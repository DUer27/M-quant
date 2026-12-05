"""Enrich existing unadjusted bars, prioritizing the missing 2023/2024 fields.

Downloads a bounded extended Tencent history; uses explicit saved Sina pv/pa.
Keeps dates, OHLCV and all known values immutable; archives each changed file.
"""
from __future__ import annotations

import argparse
import copy
import gzip
import hashlib
import json
import math
import os
import threading
import time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path

import requests

from build_unified_paper_history import atomic, encode, same_prices, same_volume, validate

TZ = timezone(timedelta(hours=8))
TX_SOURCE = "tencent.extended.daily.raw"
SINA_SOURCE = "sina.KC_MarketDataService.getKLineData"
MUTABLE = {"amount", "turnoverRate", "after_hours_volume_shares", "afterHoursAmount", "previous_close", "change_amount", "change_pct", "amplitude_pct", "fieldSources"}
DERIVED = ("previous_close", "change_amount", "change_pct", "amplitude_pct")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def numeric(value, positive=False):
    if value is None or isinstance(value, bool) or str(value).strip() == "":
        raise ValueError("Missing source number")
    result = float(value)
    if not math.isfinite(result) or result < 0 or positive and result <= 0:
        raise ValueError("Invalid source number")
    return result


def market_code(code):
    if len(code) != 6 or not code.isascii() or not code.isdigit():
        raise ValueError("Invalid security code")
    return ("sh" if code.startswith("6") else "sz" if code.startswith(("0", "3")) else "bj") + code


def parse_tencent(raw, code, asof, calendar):
    text = raw.decode("utf-8")
    if len(raw) > 4_000_000:
        raise ValueError("Oversized response")
    data = json.loads(text[text.index("{"):text.rindex("}") + 1])
    block = data.get("data", {}).get(market_code(code))
    if not isinstance(block, dict) or not isinstance(block.get("day"), list):
        raise ValueError("No requested unadjusted day series")
    records = block["day"]
    if len(records) > 1250:
        raise ValueError("More bars than requested")
    result, rejected, seen = {}, [], set()
    multiplier = 1 if code.startswith(("688", "689")) else 100
    for raw_row in records:
        if not isinstance(raw_row, list) or len(raw_row) < 9:
            raise ValueError("Malformed daily source row")
        d = raw_row[0]
        if date.fromisoformat(d).isoformat() != d or d in seen or d > asof:
            raise ValueError("Duplicate, invalid or future date")
        seen.add(d)
        if d not in calendar:
            rejected.append({"date": d, "reason": "outside_calendar"}); continue
        try:
            shares = Decimal(str(raw_row[5])) * multiplier
            if not shares.is_finite() or shares < 0 or shares != shares.to_integral_value():
                raise ValueError("Noninteger source shares")
            amount = Decimal(str(raw_row[8])) * 10000
            row = {"d": d, "o": numeric(raw_row[1], True), "c": numeric(raw_row[2], True),
                   "h": numeric(raw_row[3], True), "l": numeric(raw_row[4], True), "volume_shares": int(shares),
                   "amount": numeric(amount), "turnoverRate": numeric(raw_row[7])}
            validate(row)
            if row["volume_shares"] == 0 and row["amount"] != 0:
                raise ValueError("Positive amount without volume")
            result[d] = row
        except (ValueError, TypeError, ArithmeticError) as exc:
            rejected.append({"date": d, "reason": str(exc)})
    return result, rejected


def verify_unchanged(old, new):
    if len(old) != len(new):
        raise ValueError("Bar count changed")
    for before, after in zip(old, new):
        for key, value in before.items():
            if key == "fieldSources":
                if any(after.get(key, {}).get(k) != v for k, v in value.items()):
                    raise ValueError("Existing field provenance changed")
            elif value is not None and after.get(key) != value:
                raise ValueError("Existing field changed: " + key)
            elif key not in MUTABLE and after.get(key) != value:
                raise ValueError("Protected field changed: " + key)
        if any(k not in before and k not in MUTABLE for k in after):
            raise ValueError("Unexpected added field")


def enrich(saved, candidates, sina, calendar):
    result = copy.deepcopy(saved)
    counts, conflicts = Counter(), []
    raw_prices, raw_extras = {}, {}
    previous = next((numeric(r["c"], True) for r in reversed(sina) if r["d"] < saved["target_start"] and numeric(r["v"]) > 0 and numeric(r["c"]) > 0), None)
    for raw in sorted(sina, key=lambda r: r["d"]):
        d = raw["d"]
        if date.fromisoformat(d).isoformat() != d:
            raise ValueError("Invalid saved Sina date")
        if d < saved["target_start"] or d not in calendar or d > saved["as_of"]:
            continue
        volume = numeric(raw["v"])
        if volume == 0:
            continue
        close = numeric(raw["c"], True)
        raw_prices[d] = {"close": close, "previous": previous}
        previous = close
        pv, pa = raw.get("pv"), raw.get("pa")
        if pv is None or pa is None or str(pv).strip() == "" or str(pa).strip() == "":
            continue
        pv, pa = numeric(pv), numeric(pa)
        if not pv.is_integer() or (pv == 0) != (pa == 0) or abs(pv * close - pa) > 1.01:
            conflicts.append({"date": d, "kind": "invalid_after_hours_pair"}); continue
        raw_extras[d] = (int(pv), pa, close)

    previous_local = None
    for row in result["rows"]:
        d, extra = row["d"], candidates.get(row["d"])
        if extra:
            if same_prices(row, extra) and same_volume(row, extra):
                for key in ("amount", "turnoverRate"):
                    if row.get(key) is None:
                        row[key] = extra[key]
                        row.setdefault("fieldSources", {})[key] = TX_SOURCE
                        counts[key + "_filled"] += 1
            elif row.get("amount") is None or row.get("turnoverRate") is None:
                conflicts.append({"date": d, "kind": "daily_ohlcv_mismatch", "volume_difference_shares": extra["volume_shares"] - row["volume_shares"]})
        after = raw_extras.get(d)
        if after:
            pv, pa, close = after
            if abs(row["c"] - close) > .011 or abs(pv * row["c"] - pa) > 1.01:
                conflicts.append({"date": d, "kind": "after_hours_close_mismatch"})
            elif (row.get("after_hours_volume_shares") is not None and row["after_hours_volume_shares"] != pv or
                  row.get("afterHoursAmount") is not None and abs(row["afterHoursAmount"] - pa) > .01):
                conflicts.append({"date": d, "kind": "existing_after_hours_mismatch"})
            else:
                for key, value in (("after_hours_volume_shares", pv), ("afterHoursAmount", pa)):
                    if row.get(key) is None:
                        row[key] = value
                        row.setdefault("fieldSources", {})[key] = SINA_SOURCE
                        counts[key + "_filled"] += 1
        source_price = raw_prices.get(d)
        reference = previous_local if previous_local is not None else source_price["previous"] if source_price and abs(source_price["close"] - row["c"]) <= .011 else None
        if reference is not None and reference > 0:
            values = {"previous_close": reference, "change_amount": round(row["c"] - reference, 8),
                      "change_pct": (row["c"] / reference - 1) * 100, "amplitude_pct": (row["h"] - row["l"]) / reference * 100}
            for key, value in values.items():
                if row.get(key) is None:
                    row[key] = value
                    counts[key + "_filled"] += 1
        previous_local = row["c"]
        validate(row)
    verify_unchanged(saved["rows"], result["rows"])
    stats = result["stats"]
    for field, stat in (("amount", "amount_filled"), ("turnoverRate", "turnoverRate_filled")):
        stats[stat] = stats.get(stat, 0) + counts[field + "_filled"]
    stats["missing_amount"] = sum(r.get("amount") is None for r in result["rows"])
    stats["missing_turnover"] = sum(r.get("turnoverRate") is None for r in result["rows"])
    stats["after_hours_known"] = sum(r.get("afterHoursAmount") is not None for r in result["rows"])
    stats["after_hours_2026"] = sum(r.get("afterHoursAmount") is not None for r in result["rows"] if r["d"].startswith("2026-"))
    result["field_completion"] = {"source": TX_SOURCE, "derived_basis": "previous_observed_unadjusted_close",
        "counts": dict(counts), "conflicts": conflicts, "source_first": min(candidates, default=None), "source_last": max(candidates, default=None)}
    return result, counts, conflicts


class Runner:
    def __init__(self, args):
        self.args = args
        self.root = args.root.resolve()
        self.runtime = self.root / "outputs/live-market-data"
        self.folder = self.runtime / "unified-history"
        self.out = self.runtime / "history-field-completion"
        self.out.mkdir(exist_ok=True)
        self.calendar = set(json.loads((self.runtime / "calendar.json").read_bytes())["dates"])
        self.library = json.loads((self.root / "platform/quant-factor-platform/config/stock-library.json").read_text(encoding="utf-8-sig"))
        self.run_id = datetime.now(TZ).strftime("%Y%m%dT%H%M%S")
        self.lock, self.local, self.stop = threading.Lock(), threading.local(), threading.Event()
        self.next_request, self.http_requests, self.consecutive_failures = 0., 0, 0
        self.results = []
        self.totals = Counter()
        self.backup = self.out / "originals"
        self.initial_manifest = self.folder / "manifest.json"
        if not (self.out / "before-manifest.json").exists():
            atomic(self.out / "before-manifest.json", self.initial_manifest.read_bytes())

    def fetch(self, code, saved):
        cache = self.out / "raw" / (code + "-" + saved["as_of"] + "-1250.json.gz")
        if cache.exists():
            data = gzip.decompress(cache.read_bytes())
            records, rejected = parse_tencent(data, code, saved["as_of"], self.calendar)
            return records, rejected, cache, digest(data), True
        if self.stop.is_set():
            raise RuntimeError("circuit_open")
        if not hasattr(self.local, "session"):
            self.local.session = requests.Session()
            self.local.session.headers.update({"User-Agent": "Mozilla/5.0", "Referer": "https://gu.qq.com/"})
        for attempt in range(2):
            with self.lock:
                wait = max(0, self.next_request - time.monotonic())
                if wait:
                    time.sleep(wait)
                self.next_request = time.monotonic() + self.args.interval
                if self.stop.is_set():
                    raise RuntimeError("circuit_open")
                self.http_requests += 1
            try:
                response = self.local.session.get("https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get",
                    params={"_var": "kline_day2021", "param": f"{market_code(code)},day,{saved['target_start']},{saved['as_of']},1250,", "r": "0.8205512681390605"}, timeout=(5, 20))
                if response.status_code in (403, 429):
                    self.stop.set()
                response.raise_for_status()
                records, rejected = parse_tencent(response.content, code, saved["as_of"], self.calendar)
                atomic(cache, gzip.compress(response.content))
                with self.lock:
                    self.consecutive_failures = 0
                return records, rejected, cache, digest(response.content), False
            except (requests.RequestException, ValueError) as exc:
                if self.stop.is_set() or attempt:
                    with self.lock:
                        self.consecutive_failures += 1
                        if self.consecutive_failures >= 5:
                            self.stop.set()
                    raise exc
                time.sleep(.5)

    def process(self, stock):
        code = stock["code"]
        path = self.folder / (code + ".json")
        try:
            original = path.read_bytes()
            saved = json.loads(original)
            if self.args.resume and saved.get("field_completion", {}).get("completed") is True and saved["field_completion"].get("as_of") == saved["as_of"]:
                return {"code": code, "status": "reused", "counts": {}, "bars": saved["count"]}
            need = any(row.get("amount") is None or row.get("turnoverRate") is None for row in saved["rows"])
            candidates, rejected, cache, raw_hash, reused = {}, [], None, None, False
            source_error = None
            existing_raw = self.out / "raw" / (code + "-" + saved["as_of"] + "-1250.json.gz")
            if need or existing_raw.exists():
                try:
                    candidates, rejected, cache, raw_hash, reused = self.fetch(code, saved)
                except Exception as exc:
                    source_error = str(exc)
            receipt_path = self.runtime / "after-hours/2026" / (code + ".json")
            receipt = json.loads(receipt_path.read_bytes())
            evidence = (receipt_path.parent / receipt["raw_file"]).resolve()
            if receipt_path.parent.resolve() not in evidence.parents or receipt.get("code") != code or receipt.get("source") != SINA_SOURCE:
                raise ValueError("Wrong saved Sina receipt")
            raw = gzip.decompress(evidence.read_bytes())
            if digest(raw) != receipt["raw_sha256"]:
                raise ValueError("Saved Sina original hash mismatch")
            text = raw.decode("utf-8"); sina = json.loads(text[text.index("["):text.rindex("]") + 1])
            updated, counts, conflicts = enrich(saved, candidates, sina, self.calendar)
            completion = updated["field_completion"]
            completion.update(raw_sha256=raw_hash, rejected=rejected, completed=source_error is None,
                              source_error=source_error, as_of=saved["as_of"])
            patch_path = self.out / "normalized" / (code + ".json")
            patch = json.loads(patch_path.read_bytes()) if patch_path.exists() else {
                "schema": "mquant.history-fields.supplement.v1", "code": code, "adjust": "none", "as_of": saved["as_of"],
                "volume_unit": "shares", "amount_unit": "yuan", "rows": [], "input_sha256": {}}
            if patch.get("code") != code or patch.get("schema") != "mquant.history-fields.supplement.v1":
                raise ValueError("Invalid previous field supplement")
            patches = {r["d"]: r for r in patch["rows"]}
            for before, after in zip(saved["rows"], updated["rows"]):
                additions = {key: after[key] for key in MUTABLE - {"fieldSources"} if before.get(key) is None and after.get(key) is not None}
                if additions:
                    record = patches.setdefault(after["d"], {key: after[key] for key in ("d", "o", "h", "l", "c", "volume_shares")})
                    for key, value in additions.items():
                        if key in record and record[key] != value:
                            raise ValueError("Prior supplement conflicts with new value")
                        record[key] = value
                    record.setdefault("fieldSources", {}).update({k: v for k, v in after.get("fieldSources", {}).items() if k in additions})
            patch["rows"] = sorted(patches.values(), key=lambda r: r["d"])
            patch["completion"] = completion
            if cache is not None:
                relative = str(cache.relative_to(self.root)); raw_digest = digest(cache.read_bytes())
                patch["input_sha256"][relative] = raw_digest
                updated["input_sha256"][relative] = raw_digest
            patch_bytes = encode(patch)
            updated["input_sha256"][str(patch_path.relative_to(self.root))] = digest(patch_bytes)
            content = encode(updated)
            if self.args.apply:
                backup = self.backup / (code + ".json.gz")
                if not backup.exists():
                    atomic(backup, gzip.compress(original))
                if path.read_bytes() != original:
                    raise ValueError("Concurrent history update; refused to overwrite")
                atomic(patch_path, patch_bytes)
                atomic(path, content)
                verify_unchanged(saved["rows"], json.loads(path.read_bytes())["rows"])
            return {"code": code, "status": "source_failed" if source_error else "ok", "counts": dict(counts),
                    "bars": saved["count"], "conflicts": len(conflicts), "source_rejected": len(rejected), "network_needed": need,
                    "cache_reused": reused, "error": source_error, "remaining_amount": updated["stats"]["missing_amount"],
                    "remaining_turnover": updated["stats"]["missing_turnover"], "sha256": digest(content)}
        except Exception as exc:
            return {"code": code, "status": "failed", "error": str(exc), "counts": {}}

    def save(self, state):
        report = {"schema": "mquant.history-field-completion.v1", "run_id": self.run_id, "state": state,
                  "applied": self.args.apply, "at": datetime.now(TZ).isoformat(), "requested": self.requested,
                  "processed": len(self.results), "http_requests": self.http_requests, "circuit_open": self.stop.is_set(),
                  "statuses": dict(Counter(r["status"] for r in self.results)), "added": dict(self.totals), "records": self.results}
        atomic(self.out / "progress.json", encode(report))
        return report

    def run(self):
        stocks = self.library["stocks"]
        if self.args.codes:
            chosen = set(self.args.codes.split(",")); stocks = [s for s in stocks if s["code"] in chosen]
        if self.args.limit:
            stocks = stocks[:self.args.limit]
        self.requested = len(stocks)
        self.save("running")
        with ThreadPoolExecutor(max_workers=2) as pool:
            pending = [pool.submit(self.process, stock) for stock in stocks]
            for future in as_completed(pending):
                record = future.result(); self.results.append(record); self.totals.update(record["counts"])
                if record["status"] == "failed":
                    print(json.dumps(record), flush=True)
                if len(self.results) % 100 == 0:
                    self.save("running")
                    print(json.dumps({"processed": len(self.results), "requested": self.requested, "http_requests": self.http_requests,
                        "statuses": dict(Counter(r["status"] for r in self.results)), "added": dict(self.totals)}), flush=True)
        report = self.save("interrupted" if self.stop.is_set() else "completed")
        atomic(self.out / ("report-" + self.run_id + ".json"), encode(report))
        print(json.dumps({k: v for k, v in report.items() if k != "records"}), flush=True)
        return 0 if all(r["status"] in ("ok", "reused") for r in self.results) else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--codes", default="")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--interval", type=float, default=.25)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--resume", action="store_true")
    args = parser.parse_args()
    if args.interval < .25:
        parser.error("Requests must be at least .25 seconds apart")
    return Runner(args).run()


if __name__ == "__main__":
    raise SystemExit(main())
