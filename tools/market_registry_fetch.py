"""Fetch current SSE/SZSE/BSE listings and exchange delisting tables through AKShare.

Writes a review candidate only. It never edits the canonical market-center database.
"""
import argparse
import json
import math
import re
from datetime import date, datetime
from pathlib import Path

import akshare as ak


def plain(value):
    if value is None:
        return None
    if hasattr(value, "to_pydatetime"):
        value = value.to_pydatetime()
    if isinstance(value, (date, datetime)):
        return value.date().isoformat() if isinstance(value, datetime) else value.isoformat()
    try:
        import pandas as pd
        if pd.isna(value):
            return None
    except (TypeError, ValueError):
        pass
    text = str(value).strip()
    return None if text.lower() in {"", "nan", "nat", "none", "null", "--", "-"} else text


def rows(frame, code_column, name_column, exchange, listing_column=None, source_status=None):
    if frame is None or frame.empty:
        raise ValueError(f"{exchange} listing source returned no rows")
    result = []
    for _, row in frame.iterrows():
        code = plain(row.get(code_column))
        name = plain(row.get(name_column))
        if code is None or name is None:
            continue
        code = code.split(".")[0].zfill(6)
        if not re.fullmatch(r"\d{6}", code):
            raise ValueError(f"{exchange} source contains invalid code {code!r}")
        listing = plain(row.get(listing_column)) if listing_column else None
        if listing and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", listing):
            listing = None
        result.append({"code": code, "exchange": exchange, "name": name,
                       "listingDate": listing, "listingStatus": "listed",
                       "sourceStatus": source_status or exchange + "-current-list"})
    if not result:
        raise ValueError(f"{exchange} listing source normalized to zero rows")
    return result


def delist_rows(frame, exchange, code_column, name_column, date_column, source):
    if frame is None or frame.empty:
        # An exchange response with an explicitly empty delisting list is valid.
        return []
    found = []
    for _, row in frame.iterrows():
        code = plain(row.get(code_column))
        name = plain(row.get(name_column))
        if not code:
            raise ValueError(f"{exchange} delisting source has a row without a code")
        code = code.split(".")[0].zfill(6)
        if not re.fullmatch(r"\d{6}", code):
            raise ValueError(f"{exchange} delisting source contains invalid code {code!r}")
        if exchange == "SH" and not code.startswith("6") or exchange == "SZ" and not code.startswith(("00", "30")):
            # The exchange register may also contain B shares; this A-share registry excludes them.
            continue
        listing = plain(row.get("上市日期"))
        delisted = plain(row.get(date_column))
        for key, value in (("listingDate", listing), ("delistingDate", delisted)):
            if value and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
                try:
                    value = datetime.fromisoformat(value[:10]).date().isoformat()
                except ValueError as error:
                    raise ValueError(f"{exchange} delisting date is invalid: {value}") from error
                if key == "listingDate":
                    listing = value
                else:
                    delisted = value
        found.append({"code": code, "exchange": exchange, "name": name or code,
                      "listingDate": listing,
                      "delistingDate": delisted if exchange == "SZ" else None,
                      "delistingEventDate": delisted if exchange == "SH" else None,
                      "delistingEventLabel": "交易所名录字段：暂停上市日期" if exchange == "SH" else "终止上市日期",
                      "listingStatus": "delisted", "sourceStatus": source})
    # SSE may show more than one listing episode for a delisted company code.
    grouped = {}
    for row in found:
        key = row["code"] + "." + row["exchange"]
        old = grouped.get(key)
        if old is None:
            grouped[key] = row
            continue
        dates = {x for x in (old["delistingDate"], row["delistingDate"]) if x}
        if len(dates) > 1:
            raise ValueError(f"{exchange} repeated delisting rows conflict on terminal date for {key}")
        event_dates={x for x in (old.get('delistingEventDate'),row.get('delistingEventDate')) if x}
        if len(event_dates)>1:raise ValueError(f"{exchange} repeated delisting rows conflict on suspension event for {key}")
        listings = [x for x in (old["listingDate"], row["listingDate"]) if x]
        old["listingDate"] = min(listings) if listings else None
        old["delistingDate"] = next(iter(dates)) if dates else None
        old['delistingEventDate']=next(iter(event_dates)) if event_dates else None
        old["episodes"] = old.get("episodes", 1) + 1
    return list(grouped.values())


def fetch_candidate():
    sh_main = rows(ak.stock_info_sh_name_code(symbol="主板A股"), "证券代码", "证券简称", "SH", "上市日期", "SSE-main-current")
    sh_star = rows(ak.stock_info_sh_name_code(symbol="科创板"), "证券代码", "证券简称", "SH", "上市日期", "SSE-STAR-current")
    sz = rows(ak.stock_info_sz_name_code(symbol="A股列表"), "A股代码", "A股简称", "SZ", "A股上市日期", "SZSE-A-current")
    bj = rows(ak.stock_info_bj_name_code(), "证券代码", "证券简称", "BJ", "上市日期", "BSE-listed-current")
    current = sh_main + sh_star + sz + bj
    delisted = []
    coverage = {"SH": len(sh_main) + len(sh_star), "SZ": len(sz), "BJ": len(bj)}
    # Current AkShare lists only expose delisted registers for Shanghai and Shenzhen.
    sh_dead = ak.stock_info_sh_delist(symbol="全部")
    if sh_dead is None or not hasattr(sh_dead, "columns") or "公司代码" not in sh_dead.columns:
        raise ValueError("SSE delisting source has an unexpected schema")
    delisted += delist_rows(sh_dead, "SH", "公司代码", "公司简称", "暂停上市日期", "SSE delisting register")
    sz_dead = ak.stock_info_sz_delist(symbol="终止上市公司")
    if sz_dead is None or not hasattr(sz_dead, "columns") or not {"证券代码", "终止上市日期"}.issubset(sz_dead.columns):
        raise ValueError("SZSE delisting source has an unexpected schema")
    name_col = "证券简称" if "证券简称" in sz_dead.columns else "证券代码"
    delisted += delist_rows(sz_dead, "SZ", "证券代码", name_col, "终止上市日期", "SZSE termination register")

    ids = [r["code"] + "." + r["exchange"] for r in current]
    if len(ids) != len(set(ids)):
        dupes = sorted({key for key in ids if ids.count(key) > 1})[:20]
        raise ValueError("active listing sources contain duplicate codes: " + ",".join(dupes))
    if min(coverage["SH"], coverage["SZ"], coverage["BJ"]) < 100 or sum(coverage.values()) < 4500 or sum(coverage.values()) > 10000:
        raise ValueError("listing source coverage is outside conservative bounds: " + json.dumps(coverage))
    if any(r["listingDate"] and (r.get("delistingDate") or r.get('delistingEventDate')) and (r.get("delistingDate") or r.get('delistingEventDate')) < r["listingDate"] for r in delisted):
        raise ValueError("delisting date precedes listing date")
    current_ids = set(ids)
    delisted = [r for r in delisted if r["code"] + "." + r["exchange"] not in current_ids]
    for row in delisted:
        row["sourceStatus"] = "SSE-delisted-register" if row["exchange"] == "SH" else "SZSE-delisted-register"
    dead_ids = [r["code"] + "." + r["exchange"] for r in delisted]
    if len(dead_ids) != len(set(dead_ids)):
        raise ValueError("delisting records are not consolidated")
    return {"schema": "market.security-registry-candidate.v1", "fetchedAt": datetime.now().astimezone().isoformat(),
            "source": "AKShare exchange-maintained SSE/SZSE/BSE lists", "current": current, "delisted": delisted,
            "coverage": coverage, "notes": [
                "Current listed set combines exchange-specific lists and is not a historical point-in-time universe.",
                "Shanghai's delisting endpoint labels its date column 'suspension date'; that value is preserved as a suspension event, never promoted to a formal delisting date. Shenzhen explicitly supplies a termination date.",
                "AKShare currently exposes no equivalent BSE delisting table in this adapter; absent BSE delisted names are not inferred or fabricated.",
                "Review candidate only. Canonical master is unchanged until a complete validated snapshot is explicitly imported.",
            ]}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    candidate = fetch_candidate()
    path = Path(args.output)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(candidate, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
    print(json.dumps({"output": str(path), "coverage": candidate["coverage"],
                      "current": len(candidate["current"]), "delisted": len(candidate["delisted"]), "formalDelistingDates":sum(bool(x.get('delistingDate')) for x in candidate['delisted']),"suspensionEventDates":sum(bool(x.get('delistingEventDate')) for x in candidate['delisted']),
                      "sources": ["SSE main", "SSE STAR", "SZSE A", "BSE listed", "SSE delisted", "SZSE delisted"]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
