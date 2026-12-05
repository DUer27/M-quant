"""Fill only missing daily amount/turnover; keep dates, OHLCV and known fields immutable.

Reuse local daily caches first, then obtain outstanding fields through the installed
AKShare Tencent adapter. Provider volumes are normalized to shares, turnover to %.
Every changed original is archived before an atomic write and verified afterwards.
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
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from datetime import date, datetime
from pathlib import Path

SOURCE = "akshare.stock_zh_a_hist_tx"
MUTABLE = {"amount", "turnover", "turnover_rate_pct", "amount_source", "turnover_source"}


def missing(value):
    return value is None or not str(value).strip()


def numeric(value):
    if missing(value):
        return None
    try:
        value = float(value)
        return value if math.isfinite(value) and value >= 0 else None
    except (ValueError, TypeError):
        return None


def csv_read(data):
    reader = csv.DictReader(io.StringIO(data.decode("utf-8-sig"), newline=""))
    return list(reader.fieldnames or []), list(reader)


def csv_bytes(fields, rows):
    output = io.StringIO(newline="")
    writer = csv.DictWriter(output, fieldnames=fields, lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return output.getvalue().encode("utf-8-sig")


def turnover(row):
    return next((row.get(key) for key in ("turnover_rate_pct", "turnover") if not missing(row.get(key))), None)


def needs_fields(row):
    return missing(row.get("amount")) or missing(turnover(row))


def volume_shares(row, default="hands"):
    value = numeric(row.get("volume"))
    if value is None:
        return None
    code = str(row.get("code") or "").split(".")[0]
    legacy_tx_shares = code.startswith(("688", "689")) and row.get("source") in {"akshare.stock_zh_a_hist_tx", "tencent.ifzq.fqkline"}
    unit = str(row.get("volume_unit") or ("shares" if legacy_tx_shares else default)).lower()
    if unit in {"share", "shares"}:
        return value
    if unit in {"hand", "hands", "lot", "lots"}:
        return value * 100
    return None


def validate_rows(rows, code):
    previous = ""
    for row in rows:
        day = row.get("date", "")
        if date.fromisoformat(day).isoformat() != day or day <= previous:
            raise ValueError("Dates must be unique, valid and sorted")
        if str(row.get("code") or code).split(".")[0].zfill(6) != code:
            raise ValueError("Security code mismatch")
        previous = day


def provider_rows(rows, source, default_volume="shares", turnover_fraction=False):
    result = {}
    for row in rows:
        day = str(row.get("date") or "")[:10]
        date.fromisoformat(day)
        if day in result:
            raise ValueError("Provider returned duplicate dates")
        rate = numeric(turnover(row))
        result[day] = {"date": day, "shares": volume_shares(row, default_volume),
                       "amount": numeric(row.get("amount")),
                       "turnover": rate * 100 if turnover_fraction and rate is not None else rate,
                       "source": source if source else row.get("source", "local.daily")}
    return result


def fill(rows, candidates):
    counts = {"amount": 0, "turnover": 0, "volume_rejected": 0}
    for row in rows:
        if not needs_fields(row):
            continue
        other = candidates.get(row["date"])
        if not other:
            continue
        local = volume_shares(row)
        if local is None or other["shares"] is None or abs(local - other["shares"]) > 101:
            counts["volume_rejected"] += 1
            continue
        if missing(row.get("amount")) and other["amount"] is not None:
            row["amount"] = format(other["amount"], ".15g")
            row["amount_source"] = other["source"]
            counts["amount"] += 1
        if missing(turnover(row)) and other["turnover"] is not None:
            key = "turnover_rate_pct" if "turnover_rate_pct" in row else "turnover"
            row[key] = format(other["turnover"], ".15g")
            row["turnover_source"] = other["source"]
            counts["turnover"] += 1
    return counts


def verify_unchanged(before, after):
    if len(before) != len(after):
        raise ValueError("Daily row count changed")
    for old, new in zip(before, after):
        for key in set(old) | set(new):
            if key not in MUTABLE and old.get(key, "") != new.get(key, ""):
                raise ValueError("Protected value changed: " + key)
            if key in MUTABLE and not missing(old.get(key)) and old.get(key) != new.get(key):
                raise ValueError("Existing field changed: " + key)
        for key in ("amount", "turnover", "turnover_rate_pct"):
            if missing(old.get(key)) and not missing(new.get(key)) and numeric(new[key]) is None:
                raise ValueError("New value is invalid: " + key)


def atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
    temporary.write_bytes(data)
    os.replace(temporary, path)


class Runner:
    def __init__(self, root, apply=False, interval=.35, workers=2, limit=0):
        self.root, self.apply = Path(root).resolve(), apply
        self.raw = self.root / "outputs/sources/akshare/raw/a_share_daily"
        self.runtime = Path(os.environ.get("M_QUANT_MARKET_DATA_DIR") or self.root / "outputs/live-market-data")
        self.directory = self.runtime / "daily-field-supplement"
        self.directory.mkdir(parents=True, exist_ok=True)
        self.run_id = datetime.now().strftime("%Y%m%dT%H%M%S") + "-" + uuid.uuid4().hex[:6]
        self.backup = None
        self.backed_up = set()
        self.limit, self.workers, self.interval = limit, workers, interval
        self.request_lock, self.next_request, self.stop = threading.Lock(), 0.0, threading.Event()
        self.http_requests, self.failures = 0, 0
        self.report = {"schema": "mquant.daily-fields.tx.v1", "run_id": self.run_id,
                       "mode": "apply" if apply else "dry_run", "started_at": datetime.now().astimezone().isoformat(),
                       "policy": "Only missing amount and turnover fields; same code/date and volume in shares within 101 shares; preserve original prices, volume, dates and known fields.",
                       "local": {"files": 0, "amount": 0, "turnover": 0},
                       "network": {"codes": 0, "files": 0, "amount": 0, "turnover": 0, "errors": 0}, "stocks": []}

    def save(self, **changes):
        self.report.update(changes)
        self.report["http_requests"] = self.http_requests
        atomic(self.directory / "latest-tx.json", (json.dumps(self.report, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode("utf-8"))

    def write(self, path, original, rows):
        fields, old_rows = csv_read(original)
        verify_unchanged(old_rows, rows)
        fields += [key for key in ("amount", "turnover", "amount_source", "turnover_source")
                   if key not in fields and any(key in row for row in rows)]
        for row in rows:
            for key in fields:
                row.setdefault(key, "")
        content = csv_bytes(fields, rows)
        verify_unchanged(old_rows, csv_read(content)[1])
        if not self.apply:
            return
        if path.read_bytes() != original:
            raise ValueError("File changed concurrently; refusing to write")
        if self.backup is None:
            self.backup_path = self.directory / ("originals-" + self.run_id + ".zip")
            self.backup = zipfile.ZipFile(self.backup_path, "a", compression=zipfile.ZIP_DEFLATED)
        if path.name not in self.backed_up:
            self.backup.writestr(path.name, original)
            self.backup.fp.flush()
            self.backed_up.add(path.name)
        atomic(path, content)
        verify_unchanged(old_rows, csv_read(path.read_bytes())[1])

    def prepare_network(self):
        import requests
        import akshare as ak
        import importlib
        self.ak = ak
        self.report["akshare_version"] = ak.__version__
        module = importlib.import_module(ak.stock_zh_a_hist_tx.__module__)
        module.get_tqdm = lambda: lambda iterable, **kwargs: iterable
        original = requests.sessions.Session.request
        runner = self

        def bounded(session, *args, **kwargs):
            if runner.stop.is_set():
                raise RuntimeError("Source requests stopped by circuit breaker")
            with runner.request_lock:
                delay = runner.next_request - time.monotonic()
                if delay > 0:
                    time.sleep(delay)
                runner.next_request = time.monotonic() + runner.interval
                runner.http_requests += 1
            kwargs["timeout"] = (5, 15)
            response = original(session, *args, **kwargs)
            if response.status_code in (403, 429):
                runner.stop.set()
                raise RuntimeError("Source refused requests; stopped without bypassing limits")
            return response
        requests.sessions.Session.request = bounded
        self.restore_requests = lambda: setattr(requests.sessions.Session, "request", original)

    def fetch(self, job):
        code, start, end = job["code"], job["start"], job["end"]
        cache = self.directory / "tencent-cache" / (code + "-" + start + "-" + end + ".json.gz")
        if cache.exists():
            saved = json.loads(gzip.decompress(cache.read_bytes()))
            if saved.get("code") == code and saved.get("source") == SOURCE:
                return saved["rows"], True
        for earlier in sorted((self.directory / "tencent-cache").glob(code + "-*.json.gz")):
            saved_start, saved_end = earlier.name[7:17], earlier.name[18:28]
            if saved_start <= start and saved_end >= end:
                saved = json.loads(gzip.decompress(earlier.read_bytes()))
                if saved.get("code") == code and saved.get("source") == SOURCE:
                    return [row for row in saved["rows"] if start <= row["date"] <= end], True
        prefix = "sh" if code.startswith("6") else "sz" if code.startswith(("0", "3")) else "bj"
        frame = self.ak.stock_zh_a_hist_tx(symbol=prefix + code, start_date=start, end_date=end, adjust="")
        records = frame.to_dict(orient="records")
        clean = []
        for row in records:
            day = str(row.get("date"))[:10]
            if not start <= day <= end:
                raise ValueError("Provider date outside requested window")
            clean.append({key: (str(row[key]) if key == "date" else numeric(row.get(key)))
                          for key in ("date", "volume", "amount", "turnover")})
        candidate = list(provider_rows(clean, SOURCE, turnover_fraction=True).values())
        atomic(cache, gzip.compress(json.dumps({"code": code, "source": SOURCE, "rows": candidate}, allow_nan=False).encode()))
        return candidate, False

    def run(self):
        library = json.loads((self.root / "platform/quant-factor-platform/config/stock-library.json").read_text(encoding="utf-8-sig"))
        jobs, audit_errors = [], []
        self.save(state="local")
        for index, stock in enumerate(library["stocks"]):
            code = stock["code"]
            path = self.raw / (code + ".csv")
            if not path.exists():
                continue
            try:
                original = path.read_bytes()
                _, rows = csv_read(original)
                validate_rows(rows, code)
                if not any(needs_fields(row) for row in rows):
                    continue
                before_amount = sum(missing(row.get("amount")) for row in rows)
                before_turnover = sum(missing(turnover(row)) for row in rows)
                for local in [self.runtime / "cache" / path.name, self.runtime / "paper-universe/2026-daily-raw" / path.name]:
                    if not local.exists():
                        continue
                    _, candidates = csv_read(local.read_bytes())
                    validate_rows(candidates, code)
                    fill(rows, provider_rows(candidates, "", default_volume="hands"))
                added_amount = before_amount - sum(missing(row.get("amount")) for row in rows)
                added_turnover = before_turnover - sum(missing(turnover(row)) for row in rows)
                if added_amount + added_turnover:
                    self.write(path, original, rows)
                    self.report["local"]["files"] += 1
                    self.report["local"]["amount"] += added_amount
                    self.report["local"]["turnover"] += added_turnover
                residual = [row for row in rows if needs_fields(row)]
                if residual:
                    jobs.append({"code": code, "start": min(row["date"] for row in residual),
                                 "end": max(row["date"] for row in residual)})
            except Exception as error:
                audit_errors.append({"code": code, "reason": str(error)})
            if (index + 1) % 500 == 0:
                print(json.dumps({"stage": "local", "scanned": index + 1, "summary": self.report["local"]}), flush=True)
        if self.backup:
            self.backup.close()
            self.backup = None
        self.save(state="network", audit_errors=audit_errors, network_targets=len(jobs))
        print(json.dumps({"stage": "network_start", "targets": len(jobs), "local": self.report["local"]}), flush=True)
        if self.limit:
            jobs = jobs[:self.limit]
        self.prepare_network()
        iterator = iter(jobs)
        with ThreadPoolExecutor(max_workers=self.workers) as pool:
            pending = {}
            def submit():
                if not self.stop.is_set():
                    job = next(iterator, None)
                    if job:
                        pending[pool.submit(self.fetch, job)] = job
            for _ in range(self.workers):
                submit()
            while pending:
                done, _ = wait(pending, timeout=2, return_when=FIRST_COMPLETED)
                for future in done:
                    job = pending.pop(future)
                    result = {"code": job["code"]}
                    self.report["network"]["codes"] += 1
                    try:
                        candidates, cached = future.result()
                        path = self.raw / (job["code"] + ".csv")
                        original = path.read_bytes()
                        _, rows = csv_read(original)
                        validate_rows(rows, job["code"])
                        count = fill(rows, {row["date"]: row for row in candidates})
                        if count["amount"] + count["turnover"]:
                            self.write(path, original, rows)
                            self.report["network"]["files"] += 1
                        for key in ("amount", "turnover"):
                            self.report["network"][key] += count[key]
                        self.failures = 0
                        result.update(state="checked", cached=cached, **count,
                                      remaining_rows=sum(needs_fields(row) for row in rows))
                    except Exception as error:
                        self.failures += 1
                        self.report["network"]["errors"] += 1
                        result.update(state="error", reason=str(error)[:250])
                        if self.failures >= 5:
                            self.stop.set()
                    self.report["stocks"].append(result)
                    if len(self.report["stocks"]) == 1 or len(self.report["stocks"]) % 25 == 0:
                        self.save()
                        print(json.dumps({"stage": "network", "done": len(self.report["stocks"]), "total": len(jobs),
                                          "summary": self.report["network"], "last": result}), flush=True)
                    submit()
        if self.backup:
            self.backup.close()
        self.restore_requests()
        self.save(state="partial" if self.stop.is_set() else "completed", finished_at=datetime.now().astimezone().isoformat())
        atomic(self.directory / (self.run_id + ".json"), (json.dumps(self.report, ensure_ascii=False, indent=2) + "\n").encode())
        print(json.dumps({key: value for key, value in self.report.items() if key != "stocks"}), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--workers", type=int, default=2, choices=(1, 2, 3))
    parser.add_argument("--interval", type=float, default=.35)
    parser.add_argument("--limit", type=int, default=0)
    args = parser.parse_args()
    if args.interval < .25 or args.limit < 0:
        parser.error("interval must be >= .25; limit must be nonnegative")
    Runner(args.root, args.apply, args.interval, args.workers, args.limit).run()


if __name__ == "__main__":
    main()
