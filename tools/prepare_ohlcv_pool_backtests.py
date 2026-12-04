"""复用已核验的短期行情，补采换手率，准备六个日线组合的独立回测输入。"""
from __future__ import annotations

import argparse
import hashlib
import json
import socket
import sys
import time
from concurrent.futures import ProcessPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / 'outputs/pool-backtest'
FIELDS = 'date,code,close,turn,tradestatus,isST'


def read(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.tmp')
    temporary.write_text(json.dumps(data, ensure_ascii=False, separators=(',', ':'), allow_nan=False), encoding='utf-8')
    temporary.replace(path)


def fingerprint(path):
    return {'file': path.relative_to(ROOT).as_posix(), 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()}


def load_core():
    manifest_path = ROOT / 'outputs/core-backtest/latest-snapshot.json'
    manifest = read(manifest_path)
    path = manifest_path.parent / 'snapshots' / manifest['snapshotId'] / 'data.json'
    payload = path.read_bytes()
    if hashlib.sha256(payload).hexdigest() != manifest['snapshotId'] or manifest['sha256'] != manifest['snapshotId']:
        raise ValueError('原短期行情快照校验失败')
    return json.loads(payload), path


def worker_login():
    import baostock as bs
    socket.setdefaulttimeout(20)
    response = bs.login()
    if response.error_code != '0':
        raise ValueError('BaoStock登录失败：' + response.error_msg)


def collect_turnover(task):
    import baostock as bs
    symbol, start, end = task
    target = OUTPUT / 'source-cache/ohlcv-turnover' / (start + '_' + end) / (symbol + '.json')
    if target.exists():
        record = read(target)
        if record.get('fields') == FIELDS and record.get('symbol') == symbol and record.get('start') == start and record.get('end') == end and record.get('errorCode') == '0' and record.get('rows'):
            return symbol, str(target)
    for attempt in range(3):
        try:
            result = bs.query_history_k_data_plus(symbol, FIELDS, start_date=start, end_date=end, frequency='d', adjustflag='3')
            if result.error_code != '0':
                raise ValueError(result.error_msg)
            rows = []
            while result.next():
                rows.append(dict(zip(result.fields, result.get_row_data())))
            if result.error_code != '0' or not rows:
                raise ValueError('换手率来源为空或未完整返回：' + symbol)
            record = {'provider': 'baostock.query_history_k_data_plus', 'symbol': symbol, 'fields': FIELDS, 'start': start, 'end': end, 'errorCode': result.error_code, 'rows': rows, 'retrievedAt': datetime.now(timezone.utc).isoformat()}
            atomic(target, record)
            return symbol, str(target)
        except Exception:
            if attempt == 2:
                raise
            time.sleep(attempt + 1)
            try:
                bs.logout()
            except Exception:
                pass
            worker_login()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--start')
    parser.add_argument('--end')
    parser.add_argument('--workers', type=int, choices=[1, 2, 3], default=2)
    parser.add_argument('--collect-only', action='store_true')
    args = parser.parse_args()
    core, source_path = load_core()
    start, end = args.start or core['period']['start'], args.end or core['period']['end']
    if start < core['period']['start'] or end > core['period']['end'] or start > end or start not in core['memberships'] or end not in core['memberships']:
        raise ValueError('请选择原短期已核验快照的交易日期区间')
    tasks = [(stock['security'], start, end) for _, stock in sorted(core['stocks'].items())]
    source_paths = {}
    with ProcessPoolExecutor(max_workers=args.workers, initializer=worker_login) as pool:
        futures = {pool.submit(collect_turnover, task): task[0] for task in tasks}
        for future in as_completed(futures):
            symbol, path = future.result()
            source_paths[symbol] = Path(path)
            if len(source_paths) % 25 == 0:
                print(json.dumps({'phase': 'collect_turnover', 'processed': len(source_paths), 'total': len(tasks)}, ensure_ascii=False), flush=True)
    if args.collect_only:
        print(json.dumps({'phase': 'collected', 'stocks': len(source_paths)}, ensure_ascii=False), flush=True)
        return
    from ohlcv_strategy_factors import build_snapshots
    snapshots = build_snapshots(core, source_path, source_paths, start, end)
    emitted = []
    for snapshot in snapshots:
        payload = json.dumps(snapshot, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')
        snapshot_id = hashlib.sha256(payload).hexdigest()
        directory = OUTPUT / 'inputs' / snapshot['strategyId']
        directory.mkdir(parents=True, exist_ok=True)
        (directory / (snapshot_id + '.json')).write_bytes(payload)
        manifest = {'strategyId': snapshot['strategyId'], 'snapshotId': snapshot_id, 'period': snapshot['period'], 'stocks': len(snapshot['stocks']), 'factorDates': len(snapshot['factorSnapshots']), 'createdAt': snapshot['createdAt']}
        atomic(directory / 'latest.json', manifest)
        emitted.append(manifest)
    print(json.dumps({'phase': 'completed', 'snapshots': emitted}, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
