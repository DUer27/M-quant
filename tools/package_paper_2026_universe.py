#!/usr/bin/env python3
"""Create the checked, repository-carried 2026 full-A-share paper data bundle."""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "outputs/live-market-data/paper-universe/2026-daily-raw"
DEST = ROOT / "data-bundles/paper-a-share-2026"
ARCHIVE = "paper-a-share-2026-universe.zip"


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def fail(message: str) -> None:
    raise SystemExit(message)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=DATA, help="verified runtime data directory")
    parser.add_argument("--destination", type=Path, default=DEST, help="repository bundle directory")
    args = parser.parse_args()
    source, destination = args.source.resolve(), args.destination.resolve()
    manifest_path = source / "manifest.json"
    if not manifest_path.is_file():
        fail(f"全A数据清单不存在：{manifest_path}")
    manifest_bytes = manifest_path.read_bytes()
    manifest = json.loads(manifest_bytes.decode("utf-8-sig"))
    stocks = manifest.get("stocks")
    if (manifest.get("schema") != "paper.a-share-2026-universe.v1" or
            not isinstance(stocks, list) or not stocks or
            manifest.get("requested") != len(stocks) or manifest.get("ready") != len(stocks) or
            manifest.get("missing") != 0 or manifest.get("processed") != len(stocks)):
        fail("全A清单未完整通过：需要全部股票均ready、无missing")
    codes = [item.get("code") for item in stocks]
    if len(codes) != len(set(codes)) or any(not isinstance(code, str) or len(code) != 6 or not code.isdigit() for code in codes):
        fail("全A清单中股票代码重复或格式无效")

    contents: dict[str, bytes] = {"manifest.json": manifest_bytes}
    entries: list[dict[str, object]] = []
    daily_total = monthly_total = 0
    for stock in stocks:
        code = stock["code"]
        if stock.get("state") not in ("ready", "partial") or not isinstance(stock.get("dailyBars"), int) or stock["dailyBars"] < 2:
            fail(f"{code}日线未达到可用条件")
        daily_path = source / f"{code}.csv"
        monthly_path = source / "monthly" / f"{code}.json"
        if not daily_path.is_file() or not monthly_path.is_file():
            fail(f"{code}日线或月K文件缺失")
        daily_bytes, monthly_bytes = daily_path.read_bytes(), monthly_path.read_bytes()
        monthly = json.loads(monthly_bytes.decode("utf-8-sig"))
        if (monthly.get("schema") != "paper.a-share-2026-monthly.v1" or
                monthly.get("code") != code or monthly.get("adjust") != "none" or
                monthly.get("provider") != stock.get("provider") or
                len(monthly.get("bars", [])) != stock.get("months")):
            fail(f"{code}月K与覆盖清单不一致")
        daily_name, monthly_name = f"daily/{code}.csv", f"monthly/{code}.json"
        contents[daily_name], contents[monthly_name] = daily_bytes, monthly_bytes
        entries.extend([
            {"path": daily_name, "bytes": len(daily_bytes), "sha256": sha256(daily_bytes)},
            {"path": monthly_name, "bytes": len(monthly_bytes), "sha256": sha256(monthly_bytes)},
        ])
        daily_total += stock["dailyBars"]
        monthly_total += stock["months"]

    if monthly_total != manifest.get("monthlyBars"):
        fail("月K总条数与覆盖清单不一致")
    entries.append({"path": "manifest.json", "bytes": len(manifest_bytes), "sha256": sha256(manifest_bytes)})
    index = {
        "schema": "mquant.paper-a-share-2026-bundle-index.v1",
        "poolId": manifest.get("poolId"),
        "poolVersion": manifest.get("poolVersion"),
        "end": manifest.get("end"),
        "stockCount": len(stocks),
        "dailyBars": daily_total,
        "monthlyBars": monthly_total,
        "entries": sorted(entries, key=lambda item: str(item["path"])),
    }
    index_bytes = (json.dumps(index, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    contents["bundle-index.json"] = index_bytes

    destination.mkdir(parents=True, exist_ok=True)
    archive_path = destination / ARCHIVE
    temporary = destination / (ARCHIVE + ".tmp")
    try:
        with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6, strict_timestamps=True) as archive:
            for name in sorted(contents):
                info = zipfile.ZipInfo(name, date_time=(2026, 12, 4, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o100644 << 16
                archive.writestr(info, contents[name], compress_type=zipfile.ZIP_DEFLATED, compresslevel=6)
        temporary.replace(archive_path)
    finally:
        temporary.unlink(missing_ok=True)

    archive_bytes = archive_path.read_bytes()
    descriptor = {
        "schema": "mquant.paper-a-share-2026-bundle.v1",
        "id": "paper-a-share-2026-full-universe-" + str(manifest.get("end", "")).replace("-", ""),
        "archive": ARCHIVE,
        "sha256": sha256(archive_bytes),
        "index_sha256": sha256(index_bytes),
        "pool_id": manifest.get("poolId"),
        "pool_version": manifest.get("poolVersion"),
        "start": manifest.get("start"),
        "end": manifest.get("end"),
        "generated_at": manifest.get("generatedAt"),
        "stock_count": len(stocks),
        "daily_bars": daily_total,
        "monthly_bars": monthly_total,
        "entry_count": len(contents),
        "uncompressed_bytes": sum(map(len, contents.values())),
        "archive_bytes": len(archive_bytes),
        "source": "Tencent/Eastmoney historical daily; fixed single source per stock",
        "adjust": "none",
        "contains_accounts": False,
        "contains_credentials": False,
    }
    descriptor_path = destination / "bundle.json"
    temp_descriptor = descriptor_path.with_suffix(".json.tmp")
    temp_descriptor.write_text(json.dumps(descriptor, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temp_descriptor.replace(descriptor_path)
    print(json.dumps(descriptor, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
