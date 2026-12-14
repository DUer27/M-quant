"""低拥挤策略输入检查与原公式入口；仅检查真实输入，不生成替代因子。"""
from __future__ import annotations

import importlib.util
import json
import sqlite3
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = "joinquant_csi500_low_crowding_reversal_index_enhancement_v0"


def load_original_scores(root=ROOT):
    path = root / "outputs/position-stress/scripts/position_stress_lab.py"
    name = "mquant_pool_original_pressure_rules"
    if name not in sys.modules or Path(sys.modules[name].__file__) != path:
        spec = importlib.util.spec_from_file_location(name, path)
        module = importlib.util.module_from_spec(spec)
        sys.modules[name] = module
        spec.loader.exec_module(module)
    return sys.modules[name].add_strategy_scores


def inspect_lcr_inputs(start, end, *, root=ROOT, calendar=None, versions=("v2_1",)):
    blockers, sources = [], []
    if calendar is None:
        try:
            manifest = json.loads((root / "outputs/long-backtest/latest-snapshot.json").read_text(encoding="utf-8-sig"))
            database = root / "outputs/long-backtest/snapshots" / manifest["snapshotId"] / "data.sqlite"
            with sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True) as conn:
                calendar = [row[0] for row in conn.execute("SELECT date FROM calendar ORDER BY date")]
        except (OSError, ValueError, KeyError, sqlite3.Error) as error:
            blockers.append({"code": "ANNUAL_CALENDAR_REQUIRED", "message": str(error)})
            calendar = []
    dates = [day for day in calendar if start <= day <= end]
    before = [day for day in calendar if day < start]
    if not dates or not before or not any(day[:4] == start[:4] for day in dates) or not any(day[:4] == end[:4] for day in dates):
        blockers.append({"code": "CALENDAR_RANGE_REQUIRED", "message": "交易日历缺少请求区间或前一交易日基点"})
    by_date = defaultdict(dict)
    for path in sorted((root / "outputs/sources/joinquant/inbox/csi500_lcr_slices").glob("*.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8-sig"))
            if data.get("source") != SOURCE:
                raise ValueError("原始切片来源不符")
            count = 0
            for row in data.get("factor_rows", []):
                day = row["date"]
                if day > end:
                    continue
                code = row["code"].split(".")[0].zfill(6)
                if code in by_date[day]:
                    raise ValueError(f"{day} {code} 因子切片重复，须核对冲突")
                by_date[day][code] = row
                count += 1
            sources.append({"file": path.relative_to(root).as_posix(), "rowsThroughEnd": count})
        except (OSError, ValueError, KeyError) as error:
            blockers.append({"code": "LCR_SLICE_INVALID", "file": str(path), "message": str(error)})
    observed = sorted(by_date)
    incomplete = [day for day in observed if len(by_date[day]) != 500]
    if incomplete:
        blockers.append({"code": "HISTORICAL_UNIVERSE_INCOMPLETE", "dates": incomplete, "message": "原始中证500截面必须完整提供500只成员"})
    missing_signals = [day for i, day in enumerate(dates[:-1]) if i % 5 == 0 and day not in by_date] if any(v in versions for v in ("v0", "v1")) else []
    missing_membership = [day for day in dates[:-1] if not any(source_day <= day for source_day in observed)] if "v2_1" in versions else []
    if missing_signals:
        blockers.append({"code": "ORIGINAL_FACTOR_DATES_REQUIRED", "dates": missing_signals, "message": "缺少本次调仓日的原始因子截面"})
    if missing_membership:
        blockers.append({"code": "HISTORICAL_UNIVERSE_REQUIRED", "dates": missing_membership, "message": "缺少当时或更早已观测的历史中证500成分，禁止向前回填未来名单"})
    return {"schema": "mquant-lcr-input-check.v1", "requestedRange": {"start": start, "end": end},
            "ready": not blockers, "requiresRuntimeAudit": True, "tradingDays": len(dates),
            "observedMembershipDates": observed, "availableRange": {"start": observed[0] if observed else None, "end": observed[-1] if observed else None},
            "membershipPolicy": "last_observed_historical_slice", "blockers": blockers, "sources": sources,
            "formula": {"file": "outputs/position-stress/scripts/position_stress_lab.py", "entrypoint": "add_strategy_scores"},
            "note": "检查不执行回测；切片间成分沿用属于原策略既有口径，不证明逐日官方成分完整；行情、预热、基准及账户仍须运行时核验。"}
