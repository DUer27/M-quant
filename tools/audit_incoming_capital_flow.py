"""资金流候选 CSV 逐项差异检查。只读输入，绝不生成策略快照或出具供应商等价证明。

python -B tools/audit_incoming_capital_flow.py --csv <原始CSV> --out <新目录>
python -B tools/audit_incoming_capital_flow.py --sina --out <新目录>

退出码 0 仅表示数值和键检查通过，2 表示缺失、异常或新浪异口径。
通过后仍要由 assemble_three_year_verified_flow.py 校验独立来源和可见时间凭据。
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import re
import sqlite3
from collections import Counter
from contextlib import closing
from datetime import date, datetime, timezone, timedelta
from pathlib import Path

import prepare_verified_flow_factors as flow
from assemble_three_year_verified_flow import RAW, NEEDED
from strategy_pool_history import ROOT, read, sha256, symbol_aliases

TZ = timezone(timedelta(hours=8))
VISIBLE = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})')
CODE = re.compile('[0-9]{6}')


def requirements():
    """按冻结清单校验日期证券集合和成交额分母。拒绝异版行情。"""
    manifest = read(NEEDED)
    if manifest['schema'] != 'mquant-required-flow-keys.v1' or set(manifest['requiredSourceFields']) != set(flow.FLOW):
        raise ValueError('原策略的资金流字段契约已变化')
    required_path = flow.checked(ROOT, manifest['output'])
    db_path = None
    for item in manifest['sources']:
        path = flow.checked(ROOT, item)
        if path.name == 'data.sqlite':
            db_path = path
    if not db_path:
        raise ValueError('缺少年度成交额来源')
    keys = {}
    with required_path.open(encoding='utf-8-sig', newline='') as f:
        for row in csv.DictReader(f):
            key = row['date'], row['code']
            if (key in keys or row['isWarmup'] not in ('0', '1')
                    or row['availableAtUpperBound'] != key[0] + 'T18:30:00+08:00'):
                raise ValueError('必需键重复、预热标记或决策时间异常')
            keys[key] = int(row['isWarmup'])
    if len(keys) != manifest['requiredRows'] or sum(keys.values()) != manifest['warmupOnlyRows']:
        raise ValueError('必需键覆盖与清单不符')
    money = {}
    aliases = symbol_aliases()
    with closing(sqlite3.connect(db_path.as_uri() + '?mode=ro', uri=True)) as db:
        for code in sorted({k[1] for k in keys}):
            market_code = aliases.get(code, code)
            for d, amount, status in db.execute(
                    "SELECT date,json_extract(payload,'$.amount'),json_extract(payload,'$.tradestatus') "
                    "FROM bars WHERE code=? AND date BETWEEN ? AND ?", (market_code, manifest['firstRequired'], manifest['lastRequired'])):
                if (d, code) in keys:
                    if status != '1' or not amount or amount < 0 or not math.isfinite(amount):
                        raise ValueError(f'{d} {code} 行情无有效成交额')
                    money[d, code] = amount
    if money.keys() != keys.keys():
        raise ValueError('缺少年度库逐日成交额')
    return keys, money, manifest


def visibility(day, clock):
    if not VISIBLE.fullmatch(clock):
        return 'timestamp_format_or_timezone'
    try:
        shown = datetime.fromisoformat(clock.replace('Z', '+00:00')).astimezone(TZ)
    except (OverflowError, ValueError):
        return 'timestamp_format_or_timezone'
    deadline = datetime.fromisoformat(day + 'T18:30:00+08:00')
    # datetime 最细为微秒，纳秒尾数不能因截断而被误判为 18:30 整。
    if shown > deadline or (shown == deadline and re.search(r'\.[0-9]{6}[0-9]*[1-9][0-9]*(?:Z|[+-])', clock)):
        return 'after_decision'
    if shown < deadline.replace(hour=15, minute=0):
        return 'before_close'
    return None


def row_errors(row, money):
    errors = []
    clock_issue = visibility(row['date'], row.get('availableAt') or '')
    if clock_issue:
        errors.append(clock_issue)
    values = {}
    for field in flow.FLOW:
        try:
            value = float(row[field])
            if not math.isfinite(value):
                raise ValueError
            values[field] = value
        except (TypeError, ValueError, KeyError):
            errors.append('invalid_number:' + field)
    if len(values) != len(flow.FLOW):
        return errors
    # 沿用统一资金表的万元与百分数精度。只对照年度原价成交额，绝不将异常值自动换算。
    if abs(values['net_amount_main'] - values['net_amount_xl'] - values['net_amount_l']) > .015001:
        errors.append('main_amount_not_xl_plus_l')
    for g in flow.GROUPS:
        amount, pct = values['net_amount_' + g], values['net_pct_' + g]
        if abs(pct) > 100:
            errors.append('ratio_out_of_range:' + g)
        if abs(pct - amount * 1e6 / money) > .005001 + 5000.01 / money:
            errors.append('unit_or_denominator:' + g)
    return errors


def inspect_csv(source, keys, money):
    present, bad, extras = set(), set(), set()
    reason_counts = Counter()
    # 样例仅输出行号、日期、代码和原因，不复制不受信任的任意 CSV 单元格。
    examples = []

    def error(kind, line, key=None):
        reason_counts[kind] += 1
        if len(examples) < 40:
            examples.append(dict(kind=kind, line=line, key=key))

    count = 0
    with source.open(encoding='utf-8-sig', newline='') as f:
        reader = csv.DictReader(f, strict=True)
        columns = reader.fieldnames or []
        if len(columns) != len(set(columns)) or set(columns) != set(RAW):
            raise ValueError('CSV 列必须唯一且为 ' + ','.join(RAW))
        for row in reader:
            count += 1
            d, c = row.get('date') or '', row.get('code') or ''
            key = d, c
            try:
                if date.fromisoformat(d).isoformat() != d or not CODE.fullmatch(c):
                    raise ValueError
            except ValueError:
                error('invalid_day_or_code', reader.line_num)
                continue
            if key not in keys:
                if key in extras:
                    error('duplicate_extra_key', reader.line_num, key)
                extras.add(key)
                # 完整供应商文件可含额外证券。它们不参与统计，仍由正式输入检查核对。
                continue
            if key in present:
                error('duplicate_key', reader.line_num, key)
                bad.add(key)
            present.add(key)
            issues = ['column_count'] if None in row else []
            issues.extend(row_errors(row, money[key]))
            for issue in issues:
                bad.add(key)
                error(issue, reader.line_num, key)
    return present, bad, dict(rows=count, extraUniqueKeys=len(extras), issues=reason_counts, examples=examples)


def inspect_sina(keys):
    # 新浪原始档位只按日期和证券检查覆盖，不做任何字段映射。
    proof = read(flow.AUDIT / 'coverage.json')
    source = flow.checked(ROOT, proof['artifacts'][0])
    present = set()
    with closing(sqlite3.connect(source.as_uri() + '?mode=ro', uri=True)) as db:
        if db.execute('PRAGMA quick_check').fetchone()[0] != 'ok':
            raise ValueError('新浪原始库不可读')
        for key in db.execute('SELECT date,code FROM raw_flow WHERE valid=1'):
            if key in keys:
                present.add(key)
        missing_columns = sorted(set(RAW) - {r[1] for r in db.execute('PRAGMA table_info(raw_flow)')})
    return present, set(), dict(rawSinaSource=proof['artifacts'][0], missingColumns=missing_columns,
                                issues={'non_equivalent_vendor': len(present), 'visibility_unproven': len(present)},
                                note='新浪汇总档位无法证明与原版聚宽相同。仅检查原始覆盖，不换算分档或推定时点。')


def summarize(keys, present, bad, info, sina=False):
    missing = keys.keys() - present
    incomplete = missing | bad
    needed_daily = Counter(d for d, _ in keys)
    missing_daily = Counter(d for d, _ in missing)
    accepted = not sina and not info['issues'] and not incomplete
    return dict(schema='mquant-incoming-capital-flow.v1', checkedAt=datetime.now(TZ).isoformat(),
                status='numeric_checks_passed_pending_independent_evidence' if accepted else 'blocked',
                mode='sina_raw_coverage_only' if sina else 'candidate_csv',
                requiredRows=len(keys), presentKeys=len(present), missing=len(missing),
                missingWarmup=sum(keys[k] for k in missing), invalidKeys=len(bad),
                dailyGaps=dict(sorted(missing_daily.items())),
                fullyMissingDays=sorted(d for d, n in missing_daily.items() if n == needed_daily[d]),
                usableForNumericReview=0 if sina else len(present - bad),
                independentEvidenceVerified=False, snapshotPublished=False, backtestExecuted=False,
                details=info), incomplete


def run(source, out):
    keys, money, requirements_info = requirements()
    if source is None:
        present, bad, info = inspect_sina(keys)
    else:
        before = sha256(source)
        present, bad, info = inspect_csv(source, keys, money)
        if sha256(source) != before:
            raise ValueError('CSV 在检查时发生变动')
        info['candidateSha256'] = before
    report, remaining = summarize(keys, present, bad, info, sina=source is None)
    report.update(requirementsSha256=sha256(NEEDED), requiredCsv=requirements_info['output'],
                  strategies=requirements_info['strategies'], scriptSha256=sha256(Path(__file__).resolve()))
    out.mkdir(parents=True, exist_ok=False)
    gaps = out / 'gaps.csv'
    with gaps.open('x', encoding='utf-8', newline='') as f:
        writer = csv.writer(f)
        writer.writerow(['date', 'code', 'isWarmup', 'issue'])
        for d, c in sorted(remaining):
            writer.writerow([d, c, keys[d, c], 'invalid' if (d, c) in bad else 'missing'])
    report['gapFile'] = dict(file=gaps.name, sha256=sha256(gaps))
    with (out / 'summary.json').open('x', encoding='utf-8') as f:
        json.dump(report, f, ensure_ascii=False, indent=2, allow_nan=False)
    print(json.dumps({k: report[k] for k in ['mode', 'status', 'requiredRows', 'presentKeys', 'missing', 'invalidKeys']},
                     ensure_ascii=False))
    return 2 if report['status'] == 'blocked' else 0


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    group = p.add_mutually_exclusive_group(required=True)
    group.add_argument('--csv', type=Path)
    group.add_argument('--sina', action='store_true')
    p.add_argument('--out', type=Path, required=True, help='新建目录，包含 summary.json 和 gaps.csv')
    args = p.parse_args()
    try:
        raise SystemExit(run(args.csv, args.out))
    except (ValueError, OSError, sqlite3.Error, csv.Error) as e:
        p.error(str(e))
