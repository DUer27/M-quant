"""年度全A数据准入检查及流式SQLite快照构建；不把原价库存冒充可回测数据。"""
from __future__ import annotations
import argparse
import csv
import hashlib
import json
import sqlite3
import sys
import time
import uuid
from collections import Counter
from datetime import date, datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REQUIRED = ('historicalMembership', 'delistedCoverage', 'symbolHistory', 'corporateActions',
            'tradingStatus', 'dailyPriceLimits', 'factorWarmup', 'benchmark')


def read(path, default=None):
    if not Path(path).exists():
        return default
    return json.loads(Path(path).read_text(encoding='utf-8-sig'))


def atomic(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False), encoding='utf-8')
    # Windows的读取方或杀毒扫描可能短暂持有不允许删除的句柄。
    # 保留同一临时文件重试原子替换；持续拒绝仍抛错，不破坏旧文件。
    for attempt in range(12):
        try:
            temporary.replace(path)
            return
        except PermissionError:
            if attempt == 11:
                raise
            time.sleep(min(.02 * 2 ** attempt, .4))


def digest(path):
    value = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(block)
    return value.hexdigest()


def inventory(project_root, output, start_year=2023, end_year=2025):
    if not 2023 <= start_year <= end_year <= 2025:
        raise ValueError('当前年度规则支持2023—2025')
    market = project_root / 'outputs/live-market-data'
    universe = read(market / 'history-backfill/universe.json', {})
    stocks = universe.get('stocks', [])
    start, end = f'{start_year}-01-01', f'{end_year}-12-31'
    target = [s for s in stocks if (not s.get('listed_date') or s['listed_date'] <= end)
              and (not s.get('delisted_date') or s['delisted_date'] >= start)]
    years = {str(y): {'rows': 0, 'stocks': 0, 'complete': False} for y in range(start_year, end_year + 1)}
    missing, errors, seen, missing_lifecycle = [], [], set(), []
    valid_files, rows, suspicious = 0, 0, 0
    calendar = read(market / 'history-backfill/calendar.json', {}).get('dates', [])
    sessions = sorted(d for d in calendar if start <= d <= end)
    for index, stock in enumerate(target):
        code = stock['code']
        if not stock.get('listed_date'):
            missing_lifecycle.append(code)
        path = next((p for p in [market / 'history-archive/daily' / source / (code + '.csv')
                                 for source in ('sina-none', 'tencent-none')] if p.exists()), None)
        if path is None:
            missing.append(code)
            continue
        by_year = Counter()
        dates, previous = set(), None
        try:
            with path.open(encoding='utf-8-sig', newline='') as stream:
                reader = csv.DictReader(stream)
                if not {'date', 'code', 'open', 'close', 'volume', 'adjust'}.issubset(reader.fieldnames or []):
                    raise ValueError('缺少明确原价日线字段')
                for row in reader:
                    day = row['date']
                    if day < start or day > end:
                        continue
                    date.fromisoformat(day)
                    if row['code'] != code or row['adjust'] != 'none' or day in dates or previous and day <= previous:
                        raise ValueError('证券、原价口径或日期顺序异常')
                    dates.add(day)
                    by_year[day[:4]] += 1
                    previous = day
            if dates:
                valid_files += 1
                seen.add(code)
            minimum = max(start, stock.get('listed_date') or start)
            maximum = min(end, stock.get('delisted_date') or end)
            # CSV空缺不能直接认定停牌或漏数，仅统计待确认股票数。
            if any(minimum <= d < maximum and d not in dates for d in sessions):
                suspicious += 1
            for year, count in by_year.items():
                years[year]['rows'] += count
                years[year]['stocks'] += 1
                rows += count
        except (OSError, ValueError, KeyError) as error:
            errors.append({'code': code, 'reason': str(error)})
        if index % 100 == 0:
            atomic(output / 'preparation-status.json', {'state': 'running', 'phase': 'inventory',
                   'processed': index + 1, 'total': len(target), 'rows': rows, 'years': years})
    evidence_bundle = output / 'bundle'
    metadata = read(evidence_bundle / 'meta.json', {})
    blockers = [{'code': key, 'message': message} for key, message in [
        ('historicalMembership', '需要当时有效的沪深北每日成员，含历史退市与代码沿革；不能用当前名单回灌'),
        ('delistedCoverage', '需要核对2023—2025期间退市、终止上市和现金/股份退出处理'),
        ('symbolHistory', '北交所等代码变更需要历史映射和有效日期'),
        ('corporateActions', '需要三年及跨期登记/派发的分红送转、复权因子与未知事件明细'),
        ('tradingStatus', '原价CSV没有逐日历史ST及停牌状态，不能凭缺行推断'),
        ('dailyPriceLimits', '需要当日价格限制或特殊交易阶段证据，含北交所与新股'),
        ('factorWarmup', '需要2023年前至少126交易日预热及新池完整截面重算，不能复用沪深300分数'),
        ('benchmark', '需要完整三年及起点前一交易日的沪深300基准'),
    ] if metadata.get('evidence', {}).get(key, {}).get('verified') is not True]
    if missing:
        blockers.append({'code': 'rawFilesMissing', 'count': len(missing), 'examples': missing[:30], 'message': '部分目标证券尚无原价文件'})
    if errors:
        blockers.append({'code': 'rawFileErrors', 'count': len(errors), 'examples': errors[:30], 'message': '原价文件完整性异常'})
    if missing_lifecycle:
        blockers.append({'code': 'lifecycleDatesMissing', 'count': len(missing_lifecycle), 'examples': missing_lifecycle[:30], 'message': '证券上市日期缺失'})
    result = {'schema': 'long-backtest-readiness.v1', 'checkedAt': datetime.now(timezone.utc).isoformat(),
              'state': 'blocked' if blockers else 'bundle_pending_validation', 'universe': 'all_a',
              'requestedRange': {'start': start, 'end': end}, 'targetStocks': len(target),
              'filesWithRangeData': valid_files, 'rows': rows, 'years': years,
              'calendarSessionsObserved': len(sessions), 'stocksWithUnexplainedDateGaps': suspicious,
              'blockers': blockers, 'canRunBacktest': False,
              'sourceUniverse': str(market / 'history-backfill/universe.json'),
              'note': '库存统计不运行策略、不产生收益；缺失与停牌分别核验，不静默缩池。',
              'nextCommand': 'python tools/prepare_long_backtest.py --bundle outputs/long-backtest/bundle'}
    atomic(output / 'readiness.json', result)
    atomic(output / 'preparation-status.json', {'state': 'completed', 'phase': 'inventory',
           'processed': len(target), 'total': len(target), 'rows': rows, 'decision': result['state']})
    return result


def build_bundle(bundle, output):
    meta = read(bundle / 'meta.json')
    if not meta or meta.get('schema') != 'mquant-long-snapshot.v1':
        raise ValueError('缺少年度bundle/meta.json或结构不符')
    missing = [k for k in REQUIRED if meta.get('evidence', {}).get(k, {}).get('verified') is not True
               or not meta['evidence'][k].get('source')]
    if missing:
        raise ValueError('来源证据缺失：' + ','.join(missing))
    source_hashes = {name: digest(bundle / name) for name in
                     ['meta.json', *(table + '.jsonl' for table in
                       ('calendar', 'securities', 'bars', 'memberships', 'factors', 'actions', 'benchmark'))]}
    # 流式导入，避免把全A三年数百万行一次装入JSON内存。
    folder = output / 'building' / uuid.uuid4().hex
    folder.mkdir(parents=True)
    db_path = folder / 'data.sqlite'
    conn = sqlite3.connect(db_path)
    schema_file = ROOT / 'platform/quant-factor-platform/backtest/long-data.mjs'
    schema = schema_file.read_text(encoding='utf-8').split('export const LONG_SCHEMA=`', 1)[1].split('`;', 1)[0]
    try:
        conn.executescript(schema)
        conn.executemany('INSERT INTO meta VALUES (?,?)', [(k, json.dumps(v, ensure_ascii=False)) for k, v in meta.items()])
        tables = {
            'calendar': ('date',), 'securities': ('code', 'name', 'exchange', 'ipo_date', 'out_date', 'source'),
            'bars': ('date', 'code', 'payload'), 'memberships': ('date', 'code', 'available_at', 'source'),
            'factors': ('date', 'code', 'payload', 'available_at'), 'actions': ('code', 'payload'),
            'benchmark': ('date', 'close'),
        }
        counts = {}
        for table, keys in tables.items():
            file = bundle / f'{table}.jsonl'
            if not file.exists():
                raise ValueError('缺少数据文件：' + file.name)
            count, batch = 0, []
            with file.open(encoding='utf-8-sig') as stream:
                for line in stream:
                    row = json.loads(line)
                    values = [row.get(k) for k in keys]
                    for i, key in enumerate(keys):
                        if key == 'payload' and not isinstance(values[i], str):
                            values[i] = json.dumps(values[i], ensure_ascii=False, allow_nan=False)
                    batch.append(values)
                    if len(batch) >= 10000:
                        conn.executemany(f'INSERT INTO {table} VALUES ({",".join("?" for _ in keys)})', batch)
                        count += len(batch)
                        batch.clear()
                        atomic(output / 'preparation-status.json', {'state': 'running', 'phase': 'building', 'table': table, 'rows': count})
                if batch:
                    conn.executemany(f'INSERT INTO {table} VALUES ({",".join("?" for _ in keys)})', batch)
                    count += len(batch)
            counts[table] = count
            conn.commit()
        if conn.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
            raise ValueError('SQLite完整性校验失败')
    finally:
        conn.close()
    if any(digest(bundle / name) != checksum for name, checksum in source_hashes.items()):
        raise ValueError('构建期间输入发生变化，拒绝冻结混合版本')
    sha = digest(db_path)
    destination = output / 'snapshots' / sha
    destination.mkdir(parents=True, exist_ok=True)
    final = destination / 'data.sqlite'
    if final.exists():
        if digest(final) != sha:
            raise ValueError('已有同名快照被篡改，拒绝覆盖或继续发布')
        db_path.unlink()
    else:
        db_path.replace(final)
    manifest = {'snapshotId': sha, 'sha256': sha, 'file': 'data.sqlite', 'counts': counts,
                'period': meta.get('period'), 'universe': meta.get('universe'),
                'inputSha256': source_hashes, 'formula': meta.get('formula'),
                'builderSha256': digest(Path(__file__)),
                'createdAt': datetime.now(timezone.utc).isoformat(), 'status': 'awaiting_engine_audit'}
    existing = read(destination / 'manifest.json')
    if existing:
        if existing.get('sha256') != sha or existing.get('counts') != counts:
            raise ValueError('已有快照清单不一致，拒绝覆盖')
        manifest = existing
    else:
        atomic(destination / 'manifest.json', manifest)
    # 仅发布待执行审计快照；引擎仍必须逐日检查成员、因子、状态和规则，不信任此标记。
    atomic(output / 'latest-snapshot.json', manifest)
    atomic(output / 'preparation-status.json', {'state': 'completed', 'phase': 'building', 'snapshotId': sha, 'counts': counts})
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project-root', type=Path, default=ROOT)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--start-year', type=int, default=2023)
    parser.add_argument('--end-year', type=int, default=2025)
    parser.add_argument('--bundle', type=Path)
    args = parser.parse_args()
    output = args.output or args.project_root / 'outputs/long-backtest'
    if args.bundle:
        result = build_bundle(args.bundle, output)
    else:
        result = inventory(args.project_root, output, args.start_year, args.end_year)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    main()
