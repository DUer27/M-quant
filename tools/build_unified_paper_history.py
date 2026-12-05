"""Build a separate, reproducible unadjusted history from saved source evidence.

Never edit source caches or accounts. Use (security, trading date) keys, explicit
share/yuan units, no forward fill, and retain primary OHLCV on source conflicts.
"""
from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import json
import math
import os
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

SCHEMA = "mquant.unified-history.v1"
PROVIDER = "mquant.unified.daily.raw"
TZ = timezone(timedelta(hours=8))


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")


def digest_file(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_bytes(data)
    os.replace(temporary, path)


def number(value, positive=False):
    if value is None or isinstance(value, bool) or str(value).strip() == "":
        raise ValueError("Missing required number")
    result = float(value)
    if not math.isfinite(result) or result < 0 or positive and result <= 0:
        raise ValueError("Invalid numeric value")
    return result


def optional(value):
    return None if value is None or str(value).strip() == "" else number(value)


def valid_day(value):
    if not isinstance(value, str) or date.fromisoformat(value).isoformat() != value:
        raise ValueError("Invalid date")
    return value


def same_prices(a, b):
    return all(abs(a[k] - b[k]) <= .011 for k in ("o", "h", "l", "c"))


def same_volume(a, b):
    # Older Tencent records round shares to the nearest hand. Never replace
    # either recorded volume: tolerance is used only to validate enrichment.
    return abs(a["volume_shares"] - b["volume_shares"]) <= 101


def validate(row):
    valid_day(row["d"])
    for k in ("o", "h", "l", "c"):
        number(row[k], True)
    if row["h"] < max(row["o"], row["c"], row["l"]) - 1e-8 or row["l"] > min(row["o"], row["c"]) + 1e-8:
        raise ValueError("Invalid OHLC range")
    volume = row["volume_shares"]
    if isinstance(volume, bool) or not isinstance(volume, int) or volume < 0:
        raise ValueError("Volume must be integer shares")
    for k in ("amount", "turnoverRate", "after_hours_volume_shares", "afterHoursAmount"):
        if k in row and row[k] is not None:
            number(row[k])
    if (row.get("after_hours_volume_shares") is None) != (row.get("afterHoursAmount") is None):
        raise ValueError("Incomplete after-hours pair")
    if row.get("after_hours_volume_shares") is not None and abs(row["after_hours_volume_shares"] * row["c"] - row["afterHoursAmount"]) > 1.01:
        raise ValueError("After-hours pair conflicts with raw close")


def csv_rows(path, code):
    if not path.exists():
        return []
    result, seen = [], set()
    with path.open(encoding="utf-8-sig", newline="") as handle:
        for raw in csv.DictReader(handle):
            d = valid_day(raw["date"])
            if d in seen or str(raw.get("code", code)).split(".")[0].zfill(6) != code:
                raise ValueError("Duplicate date or wrong security in " + str(path))
            seen.add(d)
            source = raw.get("source", "")
            default = "shares" if source == "sina.history.raw" or code.startswith(("688", "689")) and source in ("akshare.stock_zh_a_hist_tx", "tencent.ifzq.fqkline") else "hands"
            unit = raw.get("volume_unit") or default
            if unit not in ("shares", "share", "hands", "hand", "lots", "lot"):
                raise ValueError("Unknown volume unit")
            shares = number(raw["volume"]) * (1 if unit in ("shares", "share") else 100)
            if abs(shares - round(shares)) > 1e-5:
                raise ValueError("Fractional share count")
            row = {"d": d, **{k: number(raw[v], True) for k, v in (("o", "open"), ("h", "high"), ("l", "low"), ("c", "close"))},
                   "volume_shares": round(shares), "amount": optional(raw.get("amount")),
                   "turnoverRate": optional(raw.get("turnover_rate_pct") or raw.get("turnover")), "source": source,
                   "adjust": raw.get("adjust", "qfq")}
            validate(row)
            result.append(row)
    return result


def merge_stock(root, stock, start, asof, calendar):
    code = stock["code"]
    runtime = root / "outputs/live-market-data"
    inputs, rows, stats, conflicts = {}, {}, Counter(), []

    def capture(path):
        data = path.read_bytes()
        inputs[str(path.relative_to(root))] = hashlib.sha256(data).hexdigest()
        return data

    # Annual known fields have priority, then the longer unadjusted archive.
    for path in (runtime / "paper-universe/2026-daily-raw" / (code + ".csv"),
                 runtime / "history-archive/daily/tencent-none" / (code + ".csv"),
                 runtime / "history-archive/daily/sina-none" / (code + ".csv")):
        if not path.exists():
            continue
        capture(path)
        for incoming in csv_rows(path, code):
            if incoming["adjust"] != "none":
                raise ValueError("Adjusted data in raw directory")
            d = incoming["d"]
            if not start <= d <= asof:
                continue
            if d not in calendar:
                raise ValueError("Primary date outside calendar: " + d)
            old = rows.get(d)
            if old and (not same_prices(old, incoming) or not same_volume(old, incoming)):
                conflicts.append({"date": d, "source": incoming["source"], "kind": "primary_ohlcv"})
                continue
            if not old:
                rows[d] = incoming
                stats["primary_bars"] += 1
            else:
                for key in ("amount", "turnoverRate"):
                    if old.get(key) is None and incoming.get(key) is not None:
                        old[key] = incoming[key]

    receipt_path = runtime / "after-hours/2026" / (code + ".json")
    if receipt_path.exists():
        receipt = json.loads(capture(receipt_path))
        if receipt.get("code") != code or receipt.get("source") != "sina.KC_MarketDataService.getKLineData" or receipt.get("adjust") != "none":
            raise ValueError("Wrong raw evidence receipt")
        evidence = (receipt_path.parent / receipt["raw_file"]).resolve()
        if receipt_path.parent.resolve() not in evidence.parents:
            raise ValueError("Evidence outside source directory")
        raw_bytes = gzip.decompress(capture(evidence))
        if hashlib.sha256(raw_bytes).hexdigest() != receipt["raw_sha256"]:
            raise ValueError("Raw source hash mismatch")
        text = raw_bytes.decode("utf-8")
        raw_rows = json.loads(text[text.index("["):text.rindex("]") + 1])
        seen = set()
        for raw in raw_rows:
            d = valid_day(raw["d"])
            if d in seen:
                raise ValueError("Duplicate raw source date")
            seen.add(d)
            if not start <= d <= asof:
                continue
            if d not in calendar:
                conflicts.append({"date": d, "kind": "outside_calendar"})
                continue
            shares = number(raw["v"])
            if not shares.is_integer():
                raise ValueError("Noninteger source shares")
            old = rows.get(d)
            if shares == 0 and (old is None or any(number(raw[k]) <= 0 for k in ("o", "h", "l", "c"))):
                stats["zero_placeholders_skipped"] += 1
                continue
            incoming = {"d": d, **{k: number(raw[k], True) for k in ("o", "h", "l", "c")},
                        "volume_shares": int(shares), "amount": None, "turnoverRate": None,
                        "source": "sina.KC_MarketDataService.getKLineData", "adjust": "none"}
            validate(incoming)
            if old and (not same_prices(old, incoming) or not same_volume(old, incoming)):
                conflicts.append({"date": d, "kind": "sina_ohlcv", "volume_difference_shares": incoming["volume_shares"] - old["volume_shares"]})
                continue
            if old:
                stats["verified_overlap"] += 1
                stats["rounded_volume_overlap"] += old["volume_shares"] != int(shares)
            else:
                rows[d] = old = incoming
                stats["extended_bars"] += 1
            pv, pa = optional(raw.get("pv")), optional(raw.get("pa"))
            if pv is not None and pa is not None:
                if not pv.is_integer() or (pv == 0) != (pa == 0) or abs(pv * incoming["c"] - pa) > 1.01 or abs(pv * old["c"] - pa) > 1.01:
                    conflicts.append({"date": d, "kind": "after_hours"})
                else:
                    old["after_hours_volume_shares"] = int(pv)
                    old["afterHoursAmount"] = pa

    independent_path = runtime / "providers/sina/daily-raw/cache" / (code + ".json")
    if independent_path.exists():
        independent = json.loads(capture(independent_path))
        if independent.get("schema") != "paper-independent-daily-cache.v1" or independent.get("code") != code or independent.get("adjust") != "none" or independent.get("volume_unit") != "share" or independent.get("amount_unit") != "yuan":
            raise ValueError("Independent daily cache has wrong basis or units")
        seen = set()
        for raw in independent["rows"]:
            d = valid_day(raw["date"])
            if d in seen:
                raise ValueError("Duplicate independent daily date")
            seen.add(d)
            old = rows.get(d)
            if not start <= d <= asof or d not in calendar:
                continue
            shares = number(raw["volume_shares"])
            if not shares.is_integer():
                raise ValueError("Independent daily fractional shares")
            incoming = {"d": d, **{k: number(raw[v], True) for k, v in (("o", "open"), ("h", "high"), ("l", "low"), ("c", "close"))},
                        "volume_shares": int(shares), "amount": optional(raw.get("amount_yuan")),
                        "turnoverRate": optional(raw.get("turnover_rate_pct")), "source": "sina.daily.raw", "adjust": "none"}
            validate(incoming)
            if old and (not same_prices(old, incoming) or not same_volume(old, incoming)):
                conflicts.append({"date": d, "kind": "independent_daily_ohlcv"})
                continue
            if old is None:
                rows[d] = incoming
                stats["independent_added_bars"] += 1
            else:
                for key in ("amount", "turnoverRate"):
                    if old.get(key) is None and incoming.get(key) is not None:
                        old[key] = incoming[key]
                        old.setdefault("fieldSources", {})[key] = incoming["source"]
                        stats[key + "_filled"] += 1

    # Missing amount and turnover are independent of price adjustment. Only use
    # same security/date with independently matched volume, keeping known values.
    for path in (root / "outputs/sources/akshare/raw/a_share_daily" / (code + ".csv"), runtime / "cache" / (code + ".csv")):
        if not path.exists():
            continue
        capture(path)
        for extra in csv_rows(path, code):
            old = rows.get(extra["d"])
            if old is None or not same_volume(old, extra):
                continue
            for key in ("amount", "turnoverRate"):
                if old.get(key) is None and extra.get(key) is not None:
                    old[key] = extra[key]
                    old.setdefault("fieldSources", {})[key] = extra["source"]
                    stats[key + "_filled"] += 1

    completion = None
    supplement_path = runtime / "history-field-completion/normalized" / (code + ".json")
    if supplement_path.exists():
        supplement = json.loads(capture(supplement_path))
        if supplement.get("schema") != "mquant.history-fields.supplement.v1" or supplement.get("code") != code or supplement.get("adjust") != "none" or supplement.get("volume_unit") != "shares" or supplement.get("amount_unit") != "yuan":
            raise ValueError("Wrong field-supplement identity, basis or units")
        for relative, expected in supplement.get("input_sha256", {}).items():
            proof = (root / relative).resolve()
            if root not in proof.parents or digest_file(proof) != expected:
                raise ValueError("Supplement source evidence changed")
            capture(proof)
        seen = set()
        for extra in supplement["rows"]:
            d = valid_day(extra["d"])
            if d in seen:
                raise ValueError("Duplicate supplemental date")
            seen.add(d)
            old = rows.get(d)
            if old is None:
                continue
            if not same_prices(old, extra) or not same_volume(old, extra):
                conflicts.append({"date": d, "kind": "supplement_ohlcv"}); continue
            for key in ("amount", "turnoverRate", "after_hours_volume_shares", "afterHoursAmount", "previous_close", "change_amount", "change_pct", "amplitude_pct"):
                if old.get(key) is None and extra.get(key) is not None:
                    value = extra[key]
                    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or key not in ("change_amount", "change_pct") and value < 0:
                        raise ValueError("Invalid supplemental value")
                    old[key] = value
                    if key in extra.get("fieldSources", {}):
                        old.setdefault("fieldSources", {})[key] = extra["fieldSources"][key]
                    if key in ("amount", "turnoverRate"):
                        stats[key + "_filled"] += 1
        completion = supplement.get("completion")
    ordered = sorted(rows.values(), key=lambda row: row["d"])
    if len(ordered) < 2:
        raise ValueError("Less than two verified historical bars")
    for row in ordered:
        validate(row)
        row.pop("adjust", None)
    stats.update(bars=len(ordered), after_hours_known=sum(row.get("afterHoursAmount") is not None for row in ordered),
                 missing_amount=sum(row.get("amount") is None for row in ordered), missing_turnover=sum(row.get("turnoverRate") is None for row in ordered),
                 after_hours_2026=sum(row.get("afterHoursAmount") is not None for row in ordered if row["d"].startswith("2026-")),
                 bars_2026=sum(row["d"].startswith("2026-") for row in ordered))
    saved = {"schema": SCHEMA, "provider": PROVIDER, "code": code, "name": stock["name"], "adjust": "none",
             "volume_unit": "shares", "amount_unit": "yuan", "target_start": start, "as_of": asof,
             "first_date": ordered[0]["d"], "last_date": ordered[-1]["d"], "count": len(ordered),
             "stats": dict(stats), "conflicts": conflicts, "input_sha256": inputs, "rows": ordered}
    if completion is not None:
        saved["field_completion"] = completion
    return saved


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--asof", default="2026-12-04")
    parser.add_argument("--start", default="2021-12-06")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--codes", default="")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--resume", action="store_true", help="Reuse unchanged successfully built files, retry missing/changed files")
    args = parser.parse_args()
    root = args.root.resolve()
    valid_day(args.start); valid_day(args.asof)
    if args.asof >= datetime.now(TZ).date().isoformat() or args.start > args.asof:
        raise ValueError("Only closed historical dates are accepted")
    runtime = root / "outputs/live-market-data"
    library = json.loads((root / "platform/quant-factor-platform/config/stock-library.json").read_text(encoding="utf-8-sig"))
    calendar = set(json.loads((runtime / "calendar.json").read_text(encoding="utf-8-sig"))["dates"])
    stocks = library["stocks"]
    if args.codes:
        codes = set(args.codes.split(",")); stocks = [s for s in stocks if s["code"] in codes]
    if args.limit:
        stocks = stocks[:args.limit]
    destination = runtime / "unified-history"
    total, records, errors = Counter(), [], []
    for stock in stocks:
        try:
            saved = None
            reused = False
            prior_path = destination / (stock["code"] + ".json")
            if args.resume and prior_path.exists():
                prior_bytes = prior_path.read_bytes()
                prior = json.loads(prior_bytes)
                if prior.get("schema") == SCHEMA and prior.get("code") == stock["code"] and prior.get("as_of") == args.asof and prior.get("target_start") == args.start:
                    if all(hashlib.sha256((root / path).read_bytes()).hexdigest() == expected for path, expected in prior["input_sha256"].items()):
                        saved = prior
                        reused = True
            if saved is None:
                saved = merge_stock(root, stock, args.start, args.asof, calendar)
            data = prior_bytes if reused else encode(saved)
            if args.apply and not reused:
                atomic(destination / (stock["code"] + ".json"), data)
                if json.loads((destination / (stock["code"] + ".json")).read_bytes()) != saved:
                    raise ValueError("Written data failed round-trip verification")
            total.update(saved["stats"])
            records.append({"code": stock["code"], "firstDate": saved["first_date"], "lastDate": saved["last_date"],
                            "bars": saved["count"], "conflicts": saved["conflicts"], "sha256": hashlib.sha256(data).hexdigest()})
        except Exception as exc:
            errors.append({"code": stock["code"], "error": str(exc)})
            print(json.dumps(errors[-1]), flush=True)
        if (len(records) + len(errors)) % 250 == 0:
            print(json.dumps({"processed": len(records) + len(errors), "bars": total["bars"], "errors": len(errors)}), flush=True)
    report = {"schema": "mquant.unified-history-build.v1", "pass": not errors, "applied": args.apply,
              "as_of": args.asof, "target_start": args.start, "poolVersion": library["version"],
              "requested": len(stocks), "stocks": len(records), "totals": dict(total), "records": records, "errors": errors}
    atomic(destination / ("manifest.json" if args.apply and not args.limit and not args.codes else "pilot.json"), encode(report))
    print(json.dumps({k: v for k, v in report.items() if k not in ("records", "errors")}), flush=True)
    if errors:
        print(json.dumps(errors[:20]), flush=True)
    return 0 if report["pass"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
