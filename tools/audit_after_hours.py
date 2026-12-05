"""Reproduce accepted after-hours sidecars from their retained original responses."""
import argparse
import collections
import gzip
import hashlib
import json
from pathlib import Path

from backfill_after_hours import Runner, atomic, normalize, parse_payload


def protected_snapshot(root):
    paths = [root / "outputs/sources/akshare/raw/a_share_daily", root / "outputs/live-market-data/paper-universe/2026-daily-raw"]
    return {str(path.relative_to(root)).replace("\\", "/"): hashlib.sha256(path.read_bytes()).hexdigest()
            for directory in paths for path in directory.glob("*.csv")}


def audit(root, asof, require_complete=False):
    runner = Runner(root, asof)
    codes = [stock["code"] for stock in runner.stocks]
    errors, missing, no_fields, quarantined = [], [], [], []
    boards = collections.defaultdict(collections.Counter)
    days = collections.Counter()
    total = collections.Counter()
    for code in codes:
        path = runner.directory / (code + ".json")
        if not path.exists():
            missing.append(code)
            continue
        try:
            record = json.loads(path.read_text(encoding="utf-8"))
            if record["code"] != code or record["as_of"] != asof:
                raise ValueError("Sidecar code/as-of mismatch")
            raw_path = (runner.directory / record["raw_file"]).resolve()
            if runner.directory.resolve() not in raw_path.parents:
                raise ValueError("Invalid original-response path")
            raw = gzip.decompress(raw_path.read_bytes())
            if hashlib.sha256(raw).hexdigest() != record["raw_sha256"]:
                raise ValueError("Original response SHA256 mismatch")
            # Local comparison was already recorded at collection time. Reproduce source normalization
            # independently without using mutable local histories as an input.
            source = normalize(parse_payload(raw.decode("utf-8")), code, asof, calendar=runner.calendar)
            rejected_dates = {item["date"] for item in record["rejected"]}
            expected = [row for row in source["rows"] if row["date"] not in rejected_dates]
            if expected != record["rows"] or source["source_dates"] != record["source_dates"] or source["missing_dates"] != record["missing_dates"]:
                raise ValueError("Accepted rows cannot be reproduced from raw pv/pa")
            board = "BSE" if code.startswith(("4", "8", "9")) else "STAR" if code.startswith(("688", "689")) else "ChiNext" if code.startswith("3") else "Main"
            boards[board]["stocks"] += 1
            boards[board]["stocks_with_fields"] += bool(record["rows"])
            boards[board]["known_rows"] += len(record["rows"])
            boards[board]["missing_source_rows"] += len(record["missing_dates"])
            for row in record["rows"]:
                total["known_rows"] += 1
                total["positive_rows" if row["volume_shares"] else "zero_rows"] += 1
                days[row["date"]] += 1
            total["stocks"] += 1
            total["missing_source_rows"] += len(record["missing_dates"])
            total["rejected_rows"] += len(record["rejected"])
            if not record["rows"]:
                no_fields.append(code)
            if record["rejected"]:
                quarantined.append({"code": code, "records": record["rejected"]})
            if total["stocks"] % 500 == 0:
                print(json.dumps({"audited_stocks": total["stocks"], "known_rows": total["known_rows"], "errors": len(errors)}), flush=True)
        except Exception as exc:
            errors.append({"code": code, "error": str(exc)})
    baseline_path = runner.directory / "protected-baseline.json"
    unchanged = None
    if baseline_path.exists():
        baseline = json.loads(baseline_path.read_text(encoding="utf-8"))
        current = protected_snapshot(Path(root).resolve())
        unchanged = baseline == current
        if not unchanged:
            errors.append({"error": "Protected daily CSV files changed", "files": [path for path in set(baseline) | set(current) if baseline.get(path) != current.get(path)][:50]})
    report = {"schema": "mquant.after-hours-selfcheck.v1", "as_of": asof,
              "pass": not errors and (not require_complete or not missing), "coverage_complete": not missing,
              "requested": len(codes), **dict(total),
              "protected_daily_csv_unchanged": unchanged, "boards": dict(boards), "by_day": dict(sorted(days.items())),
              "no_fields": no_fields, "not_collected": missing, "errors": errors, "quarantined": quarantined}
    atomic(runner.directory / "selfcheck.json", report)
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=str(Path(__file__).resolve().parents[1]))
    parser.add_argument("--asof", default="2026-12-04")
    parser.add_argument("--snapshot", action="store_true")
    parser.add_argument("--require-complete", action="store_true")
    args = parser.parse_args()
    if args.snapshot:
        target = Path(args.root) / "outputs/live-market-data/after-hours/2026/protected-baseline.json"
        if target.exists():
            raise SystemExit("Refusing to overwrite protected baseline")
        baseline = protected_snapshot(Path(args.root).resolve())
        atomic(target, baseline)
        print(json.dumps({"protected_csv_files": len(baseline)}))
    else:
        result = audit(args.root, args.asof, args.require_complete)
        print(json.dumps({key: value for key, value in result.items() if key not in ("by_day", "no_fields", "not_collected", "quarantined")}, ensure_ascii=False))
        if not result["pass"]:
            raise SystemExit(1)
