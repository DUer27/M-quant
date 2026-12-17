"""按原v2.1公式及官方逐日历史成分准备三年输入，不执行回测。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

from lcr_input_contract import inspect_lcr_inputs
from strategy_pool_history import ROOT, DATA, read, sha256


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check-only", action="store_true", help="仅检查输入缺口，不联网、不生成快照、不回测")
    parser.add_argument("--audit-output", type=Path)
    args = parser.parse_args()
    if (DATA / 'membership-manifest.json').exists():
        import sqlite3
        blockers = []
        manifest = read(DATA / 'membership-manifest.json')
        source = next((row for row in manifest['memberships'] if row['indexCode'] == '000905'), None)
        membership = read(DATA / source['file']) if source else {}
        annual = read(ROOT / 'outputs/long-backtest/latest-snapshot.json')
        path = ROOT / 'outputs/long-backtest/snapshots' / annual['snapshotId'] / 'data.sqlite'
        with sqlite3.connect(path.as_uri() + '?mode=ro', uri=True) as connection:
            dates = [row[0] for row in connection.execute("SELECT date FROM calendar WHERE date BETWEEN '2023-01-01' AND '2025-12-31' ORDER BY date")]
        if not source or sha256(DATA / source['file']) != source['sha256']:
            blockers.append({'code': 'MEMBERSHIP_SHA_INVALID', 'message': '官方历史成分指纹不匹配'})
        missing = [day for day in dates if len(set(membership.get('memberships', {}).get(day, []))) != 500]
        if missing:
            blockers.append({'code': 'HISTORICAL_UNIVERSE_REQUIRED', 'dates': missing})
        report = {'schema': 'mquant-lcr-input-check.v1', 'ready': bool(dates) and not blockers, 'tradingDays': len(dates),
                  'membershipPolicy': 'official_daily_reconstruction', 'source': source, 'blockers': blockers,
                  'requiresRuntimeAudit': True, 'backtestExecuted': False,
                  'formula': {'file': 'outputs/position-stress/scripts/position_stress_lab.py', 'entrypoint': 'add_strategy_scores'}}
    else:
        report = inspect_lcr_inputs("2023-01-01", "2025-12-31")
    if args.audit_output:
        args.audit_output.parent.mkdir(parents=True, exist_ok=True)
        temporary = args.audit_output.with_suffix(args.audit_output.suffix + ".tmp")
        temporary.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        temporary.replace(args.audit_output)
    print(json.dumps(report, ensure_ascii=False), flush=True)
    if not report["ready"]:
        raise SystemExit(1)
    if not args.check_only:
        from prepare_three_year_lcr_inputs import main as prepare_original
        prepare_original(('v2_1',))


if __name__ == "__main__":
    main()
