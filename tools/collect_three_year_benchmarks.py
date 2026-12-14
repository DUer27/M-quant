"""补采真实沪深300/中证500基准及预热；只准备输入，不执行回测。"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parents[1]


def atomic(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False), encoding='utf-8')
    temporary.replace(path)


def decode(record, symbol, start, end):
    if record.get('symbol') != symbol or record.get('start') != start or record.get('end') != end:
        raise ValueError('基准缓存身份或请求日期不匹配')
    payload = record['response']
    if payload.get('code') != 0:
        raise ValueError('基准数据源返回非零错误码')
    raw = payload.get('data', {}).get(symbol, {}).get('day')
    if not isinstance(raw, list) or not raw:
        raise ValueError('基准历史日线为空，禁止替代为个股或代理指数')
    rows, seen = [], set()
    for row in raw:
        day = row[0]
        if not start <= day <= end:
            continue
        if day in seen:
            raise ValueError('基准日期重复')
        seen.add(day)
        values = {key: float(row[index]) for key, index in [('open', 1), ('close', 2), ('high', 3), ('low', 4)]}
        if any(not math.isfinite(value) or value <= 0 for value in values.values()):
            raise ValueError('基准OHLC价格无效')
        if values['high'] < max(values.values()) or values['low'] > min(values.values()):
            raise ValueError('基准OHLC形态冲突')
        rows.append({'date': day, **values})
    if not rows:
        raise ValueError('接口未返回请求年份的基准行情')
    return sorted(rows, key=lambda row: row['date'])


def collect(output, *, start='2021-01-01', end='2025-12-31'):
    latest = json.loads((ROOT / 'outputs/long-backtest/latest-snapshot.json').read_text(encoding='utf-8-sig'))
    database = ROOT / 'outputs/long-backtest/snapshots' / latest['snapshotId'] / 'data.sqlite'
    with sqlite3.connect(database.as_uri() + '?mode=ro', uri=True) as connection:
        calendar = [row[0] for row in connection.execute('SELECT date FROM calendar WHERE date BETWEEN ? AND ? ORDER BY date', (start, end))]
    if not calendar:
        raise ValueError('现有交易日历没有请求区间')
    manifests = []
    for symbol, index_id in [('sh000300', '000300.XSHG'), ('sh000905', '000905.XSHG')]:
        rows, sources = [], []
        for year in range(int(start[:4]), int(end[:4]) + 1):
            low, high = max(start, f'{year}-01-01'), min(end, f'{year}-12-31')
            cache = output / 'raw/benchmarks' / f'{symbol}-{low}-{high}.json'
            record = json.loads(cache.read_text(encoding='utf-8')) if cache.exists() else None
            if record is None:
                response = requests.get('https://web.ifzq.gtimg.cn/appstock/app/fqkline/get', params={'param': f'{symbol},day,{low},{high},640,'}, headers={'User-Agent': 'Mozilla/5.0'}, timeout=(5, 20))
                response.raise_for_status()
                record = {'symbol': symbol, 'start': low, 'end': high, 'source': response.url, 'retrievedAt': datetime.now(timezone.utc).isoformat(), 'response': response.json()}
                decode(record, symbol, low, high)
                atomic(cache, record)
                time.sleep(1)
            rows.extend(decode(record, symbol, low, high))
            sources.append({'file': cache.relative_to(output).as_posix(), 'sha256': hashlib.sha256(cache.read_bytes()).hexdigest()})
            print(json.dumps({'phase': 'benchmark_input', 'symbol': symbol, 'year': year, 'rows': len(rows)}), flush=True)
        by_date = {row['date']: row for row in rows}
        if len(by_date) != len(rows):
            raise ValueError('跨年基准日期重复')
        missing = sorted(set(calendar) - set(by_date))
        if missing:
            raise ValueError(json.dumps({'index': index_id, 'missingTradingDates': missing}, ensure_ascii=False))
        record = {'schema': 'mquant-benchmark-input.v1', 'id': index_id, 'source': 'Tencent actual index daily bars', 'requestedRange': {'start': '2023-01-01', 'end': end},
                  'warmupRange': {'start': start, 'end': end}, 'rows': rows, 'sources': sources,
                  'calendarAudit': {'matchedDatabaseSnapshotId': latest['snapshotId'], 'calendarRows': len(calendar), 'missingDates': missing}, 'backtestExecuted': False}
        path = output / 'benchmarks' / f'{index_id}.json'
        atomic(path, record)
        manifests.append({'id': index_id, 'file': path.relative_to(output).as_posix(), 'sha256': hashlib.sha256(path.read_bytes()).hexdigest(), 'rows': len(rows), 'firstDate': rows[0]['date'], 'lastDate': rows[-1]['date'], 'missingCalendarDates': missing})
    result = {'schema': 'mquant-benchmarks-manifest.v1', 'status': 'complete_for_benchmarks_only', 'benchmarks': manifests, 'backtestExecuted': False}
    atomic(output / 'benchmark-manifest.json', result)
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=ROOT / 'outputs/strategy-pool-data')
    args = parser.parse_args()
    print(json.dumps(collect(args.output), ensure_ascii=False), flush=True)
