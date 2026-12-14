"""新浪原始分单库和逐日缺口审计。默认离线，保留供应商原字段及精度。"""
from __future__ import annotations

import csv
import gzip
import json
import math
import sqlite3
import time
from collections import deque
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import parse_qs, urlsplit

from strategy_pool_history import ROOT, DATA, read, sha256, symbol_aliases

OUT = DATA / 'derived/sina-history'
AUDIT = ROOT / 'outputs/audits/phase12-20261214/sina'
ENDPOINT = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.ssl_qsfx_lscjfb'
FIELDS = ('trade', 'changeratio', 'turnover', 'netamount', 'ratioamount',
          'r0', 'r1', 'r2', 'r3', 'r0_net', 'r1_net', 'r2_net', 'r3_net')
START, TARGET, END = '2022-01-01', '2023-01-01', '2025-12-31'
SOURCE = DATA / 'sina-fundflow-manifest.json'
SUPPLEMENT = OUT / 'warmup/manifest.json'
MEMBERS = DATA / 'memberships-warmup/000300.json'
TARGET_MEMBERS = DATA / 'memberships/000300.json'
LATEST = ROOT / 'outputs/long-backtest/latest-snapshot.json'


def evidence(path):
    return {'file': path.relative_to(ROOT).as_posix(), 'sha256': sha256(path)}


def symbol(code):
    return ('sh' if code.startswith('6') else 'sz') + code


def supplement(codes):
    """只为预热期额外成员取数，保留首次返回，不改动三年原始缓存。"""
    import requests

    if SUPPLEMENT.exists():
        return
    SUPPLEMENT.parent.mkdir(parents=True, exist_ok=True)
    sources = []
    with requests.Session() as session:
        session.headers.update({'User-Agent': 'Mozilla/5.0',
                                'Referer': 'https://vip.stock.finance.sina.com.cn/moneyflow/'})
        for code in sorted(codes):
            path = SUPPLEMENT.parent / (symbol(code) + '.json.gz')
            if not path.exists():
                params = {'page': 1, 'num': 10000, 'sort': 'opendate', 'asc': 0, 'daima': symbol(code)}
                response = session.get(ENDPOINT, params=params, timeout=(5, 25))
                response.raise_for_status()
                rows = response.json()
                if not isinstance(rows, list) or not rows:
                    raise ValueError(f'{code}未返回原始资金流')
                record = {'schema': 'mquant-sina-original-fundflow.v1', 'source': response.url,
                          'parameters': params, 'retrievedAt': datetime.now(timezone.utc).isoformat(), 'rows': rows}
                raw = json.dumps(record, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode()
                with path.open('xb') as stream:
                    stream.write(gzip.compress(raw, compresslevel=5, mtime=0))
                time.sleep(1.25)
            with gzip.open(path) as stream:
                sources.append({'code': code, **evidence(path), 'rawRows': len(json.load(stream)['rows'])})
    with SUPPLEMENT.open('x', encoding='utf-8') as stream:
        json.dump({'schema': 'mquant-sina-supplement.v1', 'targetSecurities': len(codes),
                   'sources': sources, 'failures': []}, stream, indent=2, ensure_ascii=False)


def unpack(item, calendar):
    path = ROOT / item['file']
    code = item['code']
    if sha256(path) != item['sha256']:
        raise ValueError(f'{code}原始缓存指纹不匹配')
    with gzip.open(path) as stream:
        record = json.load(stream)
    source = urlsplit(record['source'])
    if (source._replace(query='').geturl() != ENDPOINT or parse_qs(source.query).get('daima') != [symbol(code)]
            or record['parameters']['daima'] != symbol(code) or len(record['rows']) != item['rawRows']):
        raise ValueError(f'{code}来源、代码或行数不匹配')
    records = {}
    previous = None
    for row in record['rows']:
        day = row['opendate']
        if previous is not None and previous <= day:
            raise ValueError(f'{code}日期重复或乱序 {day}')
        previous = day
        if not START <= day <= END:
            continue
        if day not in calendar:
            raise ValueError(f'{code}非交易日数据 {day}')
        values = tuple(row.get(name) for name in FIELDS)
        try:
            valid = all(not isinstance(value, bool) and math.isfinite(float(value)) for value in values)
        except (ValueError, TypeError, OverflowError):
            valid = False
        records[day] = (valid, *values)
    return record['source'], record['retrievedAt'], records


def coverage_rows(code, days, members, statuses, records):
    """以应交易观察计算窗口，停牌不占位，入池前的真实观察也参与预热。"""
    window = deque(maxlen=5)
    for day in days:
        status = statuses.get(day)
        valid = records[day][0] if day in records else None
        if status == '1':
            kind = 'valid' if valid else 'missing' if valid is None else 'invalid'
            window.append((day, kind))
        elif status == '0':
            kind = 'suspended'
        else:
            # 未上市时还没有窗口。在已有观察后状态不明则保守阻断，不能当作停牌。
            kind = 'unknown'
            if window or code in members[day]:
                window.append((day, kind))
        if code not in members[day]:
            continue
        missing = [d for d, k in window if k != 'valid'] if status == '1' else []
        gap2 = any(k != 'valid' for _, k in list(window)[-2:]) if status == '1' else False
        yield (day, code, kind, len(window), int(gap2), int(bool(missing)), ','.join(missing))


def build_database(db, annual, members, items):
    days = [r[0] for r in annual.execute('SELECT date FROM calendar WHERE date BETWEEN ? AND ? ORDER BY date',
                                        (START, END))]
    if set(days) != set(members) or sum(d >= TARGET for d in days) != 727 or len(days) != 969:
        raise ValueError('年度行情交易日历与历史成分日期不一致')
    calendar = set(days)
    aliases = symbol_aliases()
    columns = ', '.join(f'{name} TEXT' for name in FIELDS)
    db.executescript(f"""
        PRAGMA foreign_keys=ON;
        CREATE TABLE sources (code TEXT PRIMARY KEY, canonical_code TEXT, file TEXT, sha256 TEXT,
                              url TEXT, retrieved_at TEXT, source_rows INTEGER);
        CREATE TABLE raw_flow (code TEXT REFERENCES sources, date TEXT, valid INTEGER, {columns},
                               PRIMARY KEY(code,date)) WITHOUT ROWID;
        CREATE TABLE member_coverage (date TEXT, code TEXT REFERENCES sources, status TEXT,
                                      observations INTEGER, gap2 INTEGER, gap5 INTEGER, gap_dates TEXT,
                                      PRIMARY KEY(date,code)) WITHOUT ROWID;
    """)
    sql = 'INSERT INTO raw_flow VALUES (' + ','.join('?' for _ in range(len(FIELDS) + 3)) + ')'
    for item in sorted(items, key=lambda x: x['code']):
        code = item['code']
        canonical = aliases.get(code, code)
        url, fetched, records = unpack(item, calendar)
        db.execute('INSERT INTO sources VALUES (?,?,?,?,?,?,?)',
                   (code, canonical, item['file'], item['sha256'], url, fetched, item['rawRows']))
        db.executemany(sql, ((code, day, *values) for day, values in records.items()))
        statuses = dict(annual.execute("""SELECT date,json_extract(payload,'$.tradestatus') FROM bars
                                         WHERE code=? AND date BETWEEN ? AND ?""", (canonical, START, END)))
        db.executemany('INSERT INTO member_coverage VALUES (?,?,?,?,?,?,?)',
                       coverage_rows(code, days, members, statuses, records))
    db.execute('CREATE INDEX raw_flow_date ON raw_flow(date,code)')
    db.commit()
    if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)] or db.execute('PRAGMA foreign_key_check').fetchall():
        raise ValueError('原始资金流库完整性异常')


def report(db, directory):
    query = """SELECT date, count(*) members, sum(status='valid') valid, sum(status='suspended') suspended,
               sum(status='missing') missing, sum(status='invalid') invalid, sum(status='unknown') unknown,
               sum(gap2) affected2, sum(gap5) affected5,
               sum(status IN ('valid','invalid','missing') AND observations < 5) shortHistory5
               FROM member_coverage GROUP BY date ORDER BY date"""
    cursor = db.execute(query)
    columns = [c[0] for c in cursor.description]
    daily = [dict(zip(columns, row)) for row in cursor]
    if any(r['members'] != 300 for r in daily):
        raise ValueError('成员覆盖行数异常')
    with (directory / 'daily.csv').open('w', encoding='utf-8', newline='') as stream:
        writer = csv.DictWriter(stream, fieldnames=columns)
        writer.writeheader()
        writer.writerows(daily)
    with (directory / 'affected.csv').open('w', encoding='utf-8', newline='') as stream:
        writer = csv.writer(stream)
        cursor = db.execute("""SELECT * FROM member_coverage WHERE status IN ('missing','invalid','unknown')
                               OR gap5=1 ORDER BY date,code""")
        writer.writerow([c[0] for c in cursor.description])
        writer.writerows(cursor)
    periods = {}
    for label, start, end in [('warmup', START, '2022-12-31'), ('target', TARGET, END)]:
        rows = [r for r in daily if start <= r['date'] <= end]
        periods[label] = {'days': len(rows), **{k: sum(r[k] for r in rows) for k in columns[1:]},
                          'gapDates': [r for r in rows if r['affected5'] or r['unknown']]}
    return periods


def build(fetch=False):
    members = {}
    for day, codes in read(MEMBERS)['memberships'].items():
        if START <= day <= END:
            if len(codes) != 300 or len(set(codes)) != 300:
                raise ValueError(f'{day}历史沪深300成员数异常')
            members[day] = set(codes)
    base = read(TARGET_MEMBERS)['memberships']
    if any(codes != set(base[day]) for day, codes in members.items() if day >= TARGET):
        raise ValueError('三年历史成分与含预热文件不一致')
    universe = set.union(*members.values())
    items = read(SOURCE)['sources']
    if fetch:
        supplement(universe - {item['code'] for item in items})
    items += read(SUPPLEMENT)['sources']
    if {item['code'] for item in items} != universe or len(items) != len(universe):
        raise ValueError('缺失或重复的预热期历史成员，请检查补充清单或运行 --fetch-warmup')
    snap = read(LATEST)
    path = ROOT / 'outputs/long-backtest/snapshots' / snap['snapshotId'] / snap['file']
    if sha256(path) != snap['sha256']:
        raise ValueError('年度行情来源指纹不匹配')
    AUDIT.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=OUT) as tmp:
        directory = Path(tmp)
        database = directory / 'raw.sqlite'
        with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as annual, \
                closing(sqlite3.connect(database)) as db:
            build_database(db, annual, members, items)
            periods = report(db, directory)
            count, invalid = db.execute('SELECT count(*),sum(valid=0) FROM raw_flow').fetchone()
        artifacts = []
        for src, dest in [(database, OUT), (directory / 'daily.csv', AUDIT), (directory / 'affected.csv', AUDIT)]:
            target = dest / src.name
            if not target.exists():
                src.rename(target)
            elif sha256(target) != sha256(src):
                raise FileExistsError(f'保留现有文件，不覆盖不同内容 {target}')
            artifacts.append(evidence(target))
        manifest = {
            'schema': 'mquant-sina-history-audit.v1', 'status': 'raw_only', 'securities': len(items),
            'rawRows': count, 'invalidRawRows': invalid, 'periods': periods, 'artifacts': artifacts,
            'sources': [evidence(p) for p in [SOURCE, SUPPLEMENT, MEMBERS, TARGET_MEMBERS, LATEST,
                        ROOT / 'outputs/long-backtest/pipeline/verified-symbol-mappings.csv', Path(__file__).resolve()]]
                       + [{'file': path.relative_to(ROOT).as_posix(), 'sha256': snap['sha256']}],
            'windowPolicy': '最近2/5个应交易日，含入池前预热，停牌不占位，缺失或无效时不往前补齐。预热初期样本不足另计。',
            'netAmountUnit': 'CNY', 'provider': 'Sina', 'joinquantFieldEquivalenceVerified': False,
            'availableAtVerified': False, 'strategySnapshotCreated': False, 'backtestExecuted': False}
        output = AUDIT / 'coverage.json'
        if output.exists() and read(output) != manifest:
            raise FileExistsError(f'保留现有审计 {output}')
        if not output.exists():
            with output.open('x', encoding='utf-8') as stream:
                json.dump(manifest, stream, ensure_ascii=False, indent=2)
        print(json.dumps({'securities': len(items), 'rows': count, 'periods': periods}, ensure_ascii=False))


if __name__ == '__main__':
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--fetch-warmup', action='store_true', help='仅在缺少预热补充清单时从新浪公开接口下载')
    build(parser.parse_args().fetch_warmup)
