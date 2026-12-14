"""只读共用年度行情，并将有官方证据的历史成分绑定到稳定证券身份。"""
from __future__ import annotations

import bisect
import csv
import hashlib
import json
import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / 'outputs/strategy-pool-data'


def read(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def sha256(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def symbol_aliases():
    with (ROOT / 'outputs/long-backtest/pipeline/verified-symbol-mappings.csv').open(encoding='utf-8-sig', newline='') as stream:
        return {row['oldCode']: row['canonicalCode'] for row in csv.DictReader(stream) if row['verificationStatus'] == 'verified'}


def load_market(index, *, extra_codes=()):
    manifest = read(ROOT / 'outputs/long-backtest/latest-snapshot.json')
    membership = read(DATA / 'memberships' / (index + '.json'))
    benchmark = read(DATA / 'benchmarks' / (index + '.XSHG.json'))
    aliases = symbol_aliases()
    canonical = lambda code: aliases.get(code, code)
    all_codes = sorted({canonical(code) for values in membership['memberships'].values() for code in values} | {canonical(code) for code in extra_codes})
    path = ROOT / 'outputs/long-backtest/snapshots' / manifest['snapshotId'] / 'data.sqlite'
    # 缺口检查不修改年度不可变数据库，不创建空库或假行情。
    connection = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)
    connection.row_factory = sqlite3.Row
    try:
        calendar = [row[0] for row in connection.execute("SELECT date FROM calendar WHERE date <= '2025-12-31' ORDER BY date")]
        placeholders = ','.join('?' for _ in all_codes)
        stocks = {}
        for row in connection.execute(f'SELECT * FROM securities WHERE code IN ({placeholders})', all_codes):
            stocks[row['code']] = {'name': row['name'], 'security': row['exchange'] + '.' + row['code'], 'exchange': row['exchange'], 'ipoDate': row['ipo_date'], 'outDate': row['out_date'], 'bars': [], 'adjustments': [], 'dividends': []}
        if set(stocks) != set(all_codes):
            raise ValueError('历史成员缺少年度证券身份：' + ','.join(sorted(set(all_codes) - set(stocks))))
        for row in connection.execute(f"SELECT date,code,payload FROM bars WHERE date <= '2025-12-31' AND code IN ({placeholders}) ORDER BY date,code", all_codes):
            bar = json.loads(row['payload'])
            bar['code'] = stocks[row['code']]['security']
            stocks[row['code']]['bars'].append(bar)
        for row in connection.execute(f'SELECT code,payload FROM actions WHERE code IN ({placeholders})', all_codes):
            action = json.loads(row['payload'])
            stocks[row['code']]['adjustments' if action['kind'] == 'adjustment' else 'dividends'].append(action['row'])
    finally:
        connection.close()
    events = membership['events']
    memberships = {}
    for day, codes in membership['memberships'].items():
        visible = []
        for event in events:
            boundary = event['boundary']
            effective = boundary.get('date', boundary.get('after'))
            if effective <= day and event['publishDate'] <= day:
                visible.append(effective)
        version = max(visible, default='2022-12-30')
        normalized = [canonical(code) for code in codes]
        if len(normalized) != len(set(normalized)):
            raise ValueError('同一历史截面证券代码映射产生重复身份')
        memberships[day] = {'versionDates': [version], 'members': [{'code': stocks[canonical(code)]['security'], 'historicalCode': code, 'updateDate': version} for code in codes]}
    return {'schema': 'core-backtest-snapshot.v1', 'period': {'start': '2023-01-01', 'end': '2025-12-31'}, 'calendar': calendar, 'stocks': stocks, 'memberships': memberships,
            'universe': {'id': 'csi300' if index == '000300' else 'csi500', 'membership': 'point_in_time'}, 'benchmark': benchmark['rows'],
            'sourceDatabase': {'file': path.relative_to(ROOT).as_posix(), 'sha256': manifest['sha256']}, 'sourceMembership': {'file': f'outputs/strategy-pool-data/memberships/{index}.json', 'sha256': sha256(DATA / 'memberships' / (index + '.json'))}}
