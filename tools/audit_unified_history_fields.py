"""Independently audit known-field preservation, enrichment proof and yearly coverage."""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import time
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path

from complete_unified_history_fields import market_code, verify_unchanged
from build_unified_paper_history import atomic, encode

FIELDS = {"volume": "volume_shares", "amount": "amount", "turnover": "turnoverRate", "after_hours_volume": "after_hours_volume_shares",
          "after_hours_amount": "afterHoursAmount", "previous_close": "previous_close", "change_amount": "change_amount",
          "change_pct": "change_pct", "amplitude": "amplitude_pct"}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def audit(root, limit=0, wait_for_completion=False):
    root = Path(root).resolve(); runtime = root / "outputs/live-market-data"
    out = runtime / "history-field-completion"
    initial = json.loads((out / "before-manifest.json").read_bytes())
    before, after = defaultdict(Counter), defaultdict(Counter)
    stocks_by_year = defaultdict(set)
    errors, uncompleted, source_conflicts = [], [], []
    totals, by_stock, proofs = Counter(), [], {}
    selected = initial["records"][:limit] if limit else initial["records"]
    deadline=time.monotonic()+3600
    for record in selected:
        code = record["code"]
        try:
            if wait_for_completion:
                while time.monotonic()<deadline:
                    ready=json.loads((runtime/'unified-history'/(code+'.json')).read_bytes())
                    if ready.get('field_completion',{}).get('completed'):
                        break
                    progress=json.loads((out/'progress.json').read_bytes())
                    if progress.get('state')!='running':
                        break
                    time.sleep(.5)
            backup = out / "originals" / (code + ".json.gz")
            old_bytes = gzip.decompress(backup.read_bytes())
            if sha(old_bytes) != record["sha256"]:
                raise ValueError("Original backup differs from pre-run manifest")
            old = json.loads(old_bytes)
            current = json.loads((runtime / "unified-history" / (code + ".json")).read_bytes())
            if current["count"] != old["count"] or current["count"] != len(current["rows"]) or current["adjust"] != "none" or current["volume_unit"] != "shares" or current["amount_unit"] != "yuan":
                raise ValueError("Count, basis or units changed")
            verify_unchanged(old["rows"], current["rows"])
            completion = current.get("field_completion", {})
            if not completion.get("completed"):
                uncompleted.append({"code": code, "error": completion.get("source_error", "No completed source receipt")})
            raw_file = out / "raw" / (code + "-" + current["as_of"] + "-1250.json.gz")
            tx = {}
            if raw_file.exists():
                raw = gzip.decompress(raw_file.read_bytes())
                if sha(raw) != completion.get("raw_sha256"):
                    raise ValueError("Extended source raw SHA256 mismatch")
                text = raw.decode("utf-8"); payload = json.loads(text[text.index("{"):text.rindex("}") + 1])
                tx = {row[0]: row for row in payload["data"][market_code(code)]["day"]}
            receipt = json.loads((runtime / "after-hours/2026" / (code + ".json")).read_bytes())
            evidence = runtime / "after-hours/2026" / receipt["raw_file"]
            raw_sina = gzip.decompress(evidence.read_bytes())
            if sha(raw_sina) != receipt["raw_sha256"]:
                raise ValueError("Sina evidence SHA256 mismatch")
            text = raw_sina.decode("utf-8"); sina_rows = json.loads(text[text.index("["):text.rindex("]") + 1]); sina = {r["d"]: r for r in sina_rows}
            alias = {}
            identity = completion.get('after_hours_alias')
            if identity:
                if code != '302132' or identity.get('old_code') != '300114' or identity.get('new_code') != code or identity.get('effective_date') != '2025-02-17':
                    raise ValueError('Unverified after-hours alias identity')
                proof_path = (root / identity['raw_file']).resolve()
                if root not in proof_path.parents or sha(proof_path.read_bytes()) != identity['compressed_sha256']:
                    raise ValueError('Alias evidence path/hash invalid')
                alias_raw = gzip.decompress(proof_path.read_bytes())
                if sha(alias_raw) != identity['raw_sha256']:
                    raise ValueError('Alias raw SHA256 mismatch')
                text = alias_raw.decode('utf-8')
                if '_sz300114' not in text[:text.index('[')]:
                    raise ValueError('Alias response requested a different security')
                alias = {r['d']:r for r in json.loads(text[text.index('['):text.rindex(']')+1]) if r['d'] < '2025-02-17'}
            earlier = [r for r in sina_rows if r["d"] < current["rows"][0]["d"] and float(r["v"]) > 0 and float(r["c"]) > 0]
            reference = float(earlier[-1]["c"]) if earlier else None
            code_added = Counter()
            for original, row in zip(old["rows"], current["rows"]):
                d = row["d"]
                if row["volume_shares"] < 0 or not isinstance(row["volume_shares"], int):
                    raise ValueError("Noninteger or negative shares")
                for key in ("amount", "turnoverRate", "after_hours_volume_shares", "afterHoursAmount", "amplitude_pct"):
                    if row.get(key) is not None and (not isinstance(row[key], (int, float)) or not math.isfinite(row[key]) or row[key] < 0):
                        raise ValueError("Invalid optional nonnegative value")
                for key in ("change_amount", "change_pct"):
                    if row.get(key) is not None and not math.isfinite(row[key]):
                        raise ValueError("Nonfinite return")
                for key in ("amount", "turnoverRate"):
                    if original.get(key) is None and row.get(key) is not None:
                        source = tx.get(d)
                        if source is None:
                            raise ValueError("Added field has no same-date extended source")
                        volume = Decimal(str(source[5])) * (1 if code.startswith(("688", "689")) else 100)
                        if abs(int(volume) - row["volume_shares"]) > 101 or any(abs(float(source[index])-row[field]) > .011 for index, field in ((1,"o"),(2,"c"),(3,"h"),(4,"l"))):
                            raise ValueError("Added amount/turnover lacks matching source OHLCV")
                        expected = float(Decimal(str(source[8])) * 10000) if key == "amount" else float(source[7])
                        if row[key] != expected:
                            raise ValueError("Added amount/turnover differs from source units")
                        code_added[key] += 1
                for key, source_key in (("after_hours_volume_shares", "pv"), ("afterHoursAmount", "pa")):
                    if original.get(key) is None and row.get(key) is not None:
                        is_alias = row.get('fieldSources', {}).get(key) == 'sina.KC_MarketDataService.getKLineData:sz300114'
                        source = alias.get(d) if is_alias else sina.get(d)
                        if source is None or source.get(source_key) is None or row[key] != float(source[source_key]):
                            raise ValueError("Added after-hours value has no explicit same-date source")
                        if is_alias and (abs(int(source['v'])-row['volume_shares'])>101 or any(abs(float(source[k])-row[k])>.011 for k in ('o','h','l','c'))):
                            raise ValueError('Alias source does not match same-date OHLCV')
                        code_added[key] += 1
                explicit = sina.get(d)
                if explicit and explicit.get('pv') is not None and explicit.get('pa') is not None:
                    try:
                        pv,pa,close=float(explicit['pv']),float(explicit['pa']),float(explicit['c'])
                        eligible=math.isfinite(pv) and math.isfinite(pa) and pv>=0 and pa>=0 and pv.is_integer() and (pv==0)==(pa==0) and abs(pv*close-pa)<=1.01 and abs(close-row['c'])<=.011 and abs(pv*row['c']-pa)<=1.01
                        if eligible and (row.get('after_hours_volume_shares') is None or row.get('afterHoursAmount') is None):
                            raise RuntimeError('Eligible explicit after-hours source was left missing')
                    except (TypeError,ValueError):
                        pass
                if row.get("after_hours_volume_shares") is not None:
                    if not isinstance(row["after_hours_volume_shares"], int) or abs(row["after_hours_volume_shares"]*row["c"]-row["afterHoursAmount"]) > 1.01:
                        raise ValueError("After-hours unit/close relation invalid")
                if row.get("previous_close") is not None:
                    if reference is None or abs(row["previous_close"]-reference) > 1e-7:
                        raise ValueError("Previous close not reproduced from real earlier bar")
                    expected = {"change_amount": row["c"]-reference, "change_pct": (row["c"]/reference-1)*100,
                                "amplitude_pct": (row["h"]-row["l"])/reference*100}
                    if any(abs(row[k]-v)>1e-6 for k,v in expected.items()):
                        raise ValueError("Change/amplitude formula mismatch")
                reference = row["c"]
                year=d[:4]; stocks_by_year[year].add(code)
                before[year]["bars"] += 1; after[year]["bars"] += 1
                for name, field in FIELDS.items():
                    before[year][name+"_known"] += original.get(field) is not None
                    after[year][name+"_known"] += row.get(field) is not None
                totals["preserved_bars"] += 1
            totals.update({"added_"+k:v for k,v in code_added.items()})
            for path, expected in current["input_sha256"].items():
                if path in proofs and proofs[path] != expected:
                    raise ValueError("Inconsistent input hash")
                proofs[path] = expected
            if completion.get("conflicts"):
                source_conflicts.append({"code":code,"records":completion["conflicts"]})
            by_stock.append({"code":code,"added":dict(code_added),"bars":current["count"],"missing_amount":current["stats"]["missing_amount"],"missing_turnover":current["stats"]["missing_turnover"]})
            totals["stocks"] += 1
        except Exception as exc:
            errors.append({"code":code,"error":str(exc)})
        if (totals["stocks"]+len(errors)) % 500 == 0:
            print(json.dumps({"audited":totals["stocks"],"errors":len(errors)}),flush=True)
    for path, expected in proofs.items():
        try:
            if sha((root/path).read_bytes()) != expected:
                raise ValueError("Source evidence changed")
        except Exception as exc:
            errors.append({"path":path,"error":str(exc)})
    protected = json.loads((runtime/'unified-history/protected-accounts.json').read_bytes())
    for path, expected in protected.items():
        if sha((root/path).read_bytes()) != expected:
            errors.append({"path":path,"error":"Protected account/config changed"})
    years={year:{"stocks":len(stocks_by_year[year]),"before":dict(before[year]),"after":dict(after[year]),
                 "missing_after":{name:after[year]["bars"]-after[year][name+"_known"] for name in FIELDS}}
           for year in sorted(after)}
    report={"schema":"mquant.history-fields-audit.v1","pass":not errors and not uncompleted,"format_pass":not errors,
            "at":datetime.now(timezone(timedelta(hours=8))).isoformat(),"totals":dict(totals),"by_year":years,
            "source_files_verified":len(proofs),"protected_account_files":len(protected),"uncompleted":uncompleted,
            "source_conflicts":source_conflicts,"errors":errors,"stocks":by_stock}
    atomic(out/('pilot-selfcheck.json' if limit else 'selfcheck.json'),encode(report))
    print(json.dumps({k:v for k,v in report.items() if k not in ('source_conflicts','stocks')}),flush=True)
    return report


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root',type=Path,default=Path(__file__).resolve().parents[1])
    parser.add_argument('--limit',type=int,default=0)
    parser.add_argument('--wait-for-completion',action='store_true')
    args=parser.parse_args()
    raise SystemExit(0 if audit(args.root,args.limit,args.wait_for_completion)['pass'] else 1)
