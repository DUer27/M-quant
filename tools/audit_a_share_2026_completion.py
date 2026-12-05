"""Audit full-library 2026 coverage, prior-bar immutability, and monthly consistency."""
import argparse
import collections
import csv
import gzip
import io
import json
import math
import zipfile
from pathlib import Path

from backfill_after_hours import atomic
from complete_a_share_2026 import FIELDS, Runner, csv_read, independent_gaps, num, optional, parse_tencent, same_bar
from prepare_paper_2026_universe import aggregate_months


def monthly(rows):
    normalized = {}
    for row in rows:
        normalized[row["date"]] = {**row, **{key: num(row[key]) for key in ("open", "high", "low", "close", "volume")},
            "amount": optional(row.get("amount")), "turnover_rate_pct": optional(row.get("turnover_rate_pct"))}
    return aggregate_months(normalized)


def equivalent(a, b):
    if a is None or b is None:
        return a is None and b is None
    try:
        return math.isclose(float(a), float(b), rel_tol=1e-10, abs_tol=1e-6)
    except (ValueError, TypeError):
        return a == b


def audit(root, asof, canonicalize_monthly=False):
    runner = Runner(root, asof)
    progress = json.loads((runner.directory / "progress.json").read_text(encoding="utf-8"))
    if progress["state"] != "completed" or progress["notRequested"]:
        raise ValueError("Full-library collection has not completed")
    backup_path = runner.directory / progress["backup"]
    errors, earlier, source_gaps, field_review, zero_placeholders = [], [], [], [], []
    counters = collections.Counter()
    by_date = collections.Counter()
    backup = zipfile.ZipFile(backup_path)
    manifest = json.loads((runner.annual / "manifest.json").read_text(encoding="utf-8"))
    records = {row["code"]: row for row in manifest["stocks"]}
    for index, (code, stock) in enumerate(runner.stocks.items(), 1):
        try:
            rows = csv_read(runner.annual / (code + ".csv"))
            source = parse_tencent(gzip.decompress((runner.directory / "raw" / (code + "-" + asof + ".json.gz")).read_bytes()).decode("utf-8"),
                                   code, stock["name"], asof, runner.calendar)
            wanted = {row["date"]: row for row in source if row["date"].startswith("2026-")}
            saved = {row["date"]: row for row in rows}
            if len(rows) != len(saved) or list(saved) != sorted(saved) or not wanted.keys() <= saved.keys():
                raise ValueError("Dates duplicate, unordered or missing source dates")
            if not rows or rows[-1]["date"] > asof:
                raise ValueError("Empty series or unclosed future row")
            for row in rows:
                if row["code"] != code or row["adjust"] != "none" or row["source"] != "tencent.ifzq.kline.raw" or row["volume_unit"] != "shares" or not row["date"].startswith("2026-") or row["date"] not in runner.calendar:
                    raise ValueError("Code, price basis, unit, source or calendar differs")
                if row["date"] in wanted and not same_bar(row, wanted[row["date"]]):
                    raise ValueError("Saved bar conflicts with raw source")
                for key in ("amount", "turnover_rate_pct"):
                    if optional(row.get(key)) is None:
                        raise ValueError("Amount/turnover remains missing")
                by_date[row["date"]] += 1
            old = list(csv.DictReader(io.StringIO(backup.read(code + ".csv").decode("utf-8-sig"))))
            for row in old:
                current = saved.get(row["date"])
                if not current:
                    raise ValueError("Existing bar was removed")
                for key, value in row.items():
                    if key in ("amount", "turnover_rate_pct") and not str(value or "").strip():
                        continue
                    if str(current.get(key, "")) != str(value):
                        raise ValueError("Existing known field changed: " + row["date"] + "/" + key)
            counters["preserved_prior_bars"] += len(old)
            counters["added_bars"] += len(rows) - len(old)
            monthly_path = runner.annual / "monthly" / (code + ".json")
            month = json.loads(monthly_path.read_text(encoding="utf-8"))
            expected_months = monthly(rows)
            if len(month["bars"]) != len(expected_months):
                raise ValueError("Month count differs from daily aggregation")
            for a, b in zip(month["bars"], expected_months):
                if a["month"] != b["month"] or any(not equivalent(a.get(key), b.get(key)) for key in ("o", "h", "l", "c", "v", "amount", "turnoverRate", "days")):
                    raise ValueError("Monthly OHLCV/amount/turnover differs from daily aggregation")
            if canonicalize_monthly:
                month["bars"] = expected_months
                atomic(monthly_path, month)
            record = records[code]
            if record["dailyBars"] != len(rows) or record["lastDate"] != rows[-1]["date"]:
                raise ValueError("UI index coverage is stale")
            receipt_path = runner.runtime / "after-hours/2026" / (code + ".json")
            if receipt_path.exists():
                receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
                gaps, placeholders = independent_gaps(receipt, receipt_path.parent, saved.keys(), asof)
                if placeholders:
                    zero_placeholders.append({"code": code, "dates": placeholders})
                if gaps:
                    source_gaps.append({"code": code, "dates": gaps})
                    raise ValueError("Dates independently present in Sina are still missing")
            reviews = [row["date"] for row in source if row["date"].startswith("2026-") and row.get("amount_volume_review")]
            if reviews:
                field_review.append({"code": code, "dates": reviews})
            if rows[-1]["date"] < asof:
                earlier.append({"code": code, "name": stock["name"], "lastDate": rows[-1]["date"], "reason": "No later day bars in returned sources; not inferred as suspension"})
            counters["stocks"] += 1
            counters["daily_bars"] += len(rows)
            counters["monthly_bars"] += len(expected_months)
            counters["latest_stocks"] += rows[-1]["date"] == asof
        except Exception as exc:
            errors.append({"code": code, "error": str(exc)})
        if index % 500 == 0:
            print(json.dumps({"audited": index, "ok": counters["stocks"], "errors": len(errors)}), flush=True)
    backup.close()
    report = {"schema": "mquant.a-share-2026-completion-selfcheck.v1", "targetDate": asof, "pass": not errors and counters["stocks"] == len(runner.stocks),
        "requested": len(runner.stocks), **dict(counters), "priorKnownFieldsUnchanged": not any("Existing" in row["error"] for row in errors),
        "sourceGaps": source_gaps, "earlierSourceEnd": earlier, "amountVolumeReview": field_review,
        "zeroVolumePlaceholders": zero_placeholders, "zeroVolumePlaceholderCount": sum(len(row["dates"]) for row in zero_placeholders),
        "errors": errors, "byDate": dict(sorted(by_date.items())),
        "canonicalizedMonthlyNumbers": canonicalize_monthly, "backup": progress["backup"]}
    atomic(runner.directory / "selfcheck.json", report)
    print(json.dumps({key: value for key, value in report.items() if key not in ("byDate", "amountVolumeReview", "zeroVolumePlaceholders")}), flush=True)
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=str(Path(__file__).resolve().parents[1]))
    parser.add_argument("--asof", default="2026-12-04")
    parser.add_argument("--canonicalize-monthly", action="store_true")
    args = parser.parse_args()
    report = audit(args.root, args.asof, args.canonicalize_monthly)
    if not report["pass"]:
        raise SystemExit(1)
