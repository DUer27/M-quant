"""Independent Sina raw daily history. Never reads TDX or adjusted observation caches."""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta, timezone
import json
import math
from pathlib import Path
import subprocess
import sys
import threading
import time
import uuid

SOURCE = 'sina.daily.raw'
CHINA = timezone(timedelta(hours=8))


def atomic(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    temp.write_text(json.dumps(value, ensure_ascii=False, allow_nan=False), encoding='utf-8')
    temp.replace(path)


def normalize_rows(records, today, count=250):
    if not isinstance(records, list) or len(records) > 20000:
        raise ValueError('日线条数无效')
    rows = {}
    for raw in records:
        day = str(raw['date'])[:10]
        if date.fromisoformat(day).isoformat() != day:
            raise ValueError('日线日期无效')
        if day >= today:
            continue  # Do not pass an unclosed current day to the historical model.
        prices = [float(raw[k]) for k in ['open', 'high', 'low', 'close']]
        if any(not math.isfinite(p) or p <= 0 or p > 1000000 or abs(p * 100 - round(p * 100)) > 1e-5 for p in prices):
            raise ValueError('不复权价格无效或未精确到分')
        o, h, l, c = prices
        if h < max(o, c, l) or l > min(o, c):
            raise ValueError('日线OHLC范围冲突')
        volume = float(raw['volume'])
        amount = raw.get('amount')
        amount = None if amount is None else float(amount)
        if not math.isfinite(volume) or volume < 0 or not volume.is_integer() or amount is not None and (not math.isfinite(amount) or amount < 0):
            raise ValueError('日线成交量或成交额无效')
        row = dict(date=day, open=o, high=h, low=l, close=c, volume_shares=int(volume), amount_yuan=amount)
        # AKShare's Sina daily turnover is a ratio, not percentage points.
        for name, source, scale in [('turnover_rate_pct', 'turnover', 100), ('after_hours_volume_shares', 'after_hours_volume_shares', 1), ('after_hours_amount_yuan', 'after_hours_amount_yuan', 1)]:
            value = raw.get(source)
            if value is not None:
                value = float(value)
                if not math.isfinite(value) or value < 0:
                    raise ValueError('日线附加量额或换手率无效')
                row[name] = value * scale
        if day in rows and rows[day] != row:
            raise ValueError('相同日期存在冲突日线')
        rows[day] = row
    result = sorted(rows.values(), key=lambda r: r['date'])[-count:]
    if len(result) < 25:
        raise ValueError('至少需要25根过去日线，未写入缓存')
    return result


def fetch_raw(code, start, end, timeout):
    # The provider has no public per-call timeout; isolate each symbol in a bounded child.
    child = subprocess.run([sys.executable, str(Path(__file__).resolve()), '--one', code, '--start', start, '--end', end], capture_output=True, text=True, encoding='utf-8', timeout=timeout)
    if child.returncode:
        raise RuntimeError((child.stderr.strip() or '新浪接口未返回数据')[-240:])
    return json.loads(child.stdout)


def run(snapshot, runtime, fetch=fetch_raw, clock=lambda: datetime.now(CHINA), timer=time.monotonic):
    runtime = Path(runtime)
    stocks = snapshot.get('stocks')
    import re
    if not isinstance(stocks, list) or not 1 <= len(stocks) <= 150 or len({s['code'] for s in stocks}) != len(stocks) or any(not re.fullmatch(r'(00|30|60)\d{4}', s['code']) for s in stocks):
        raise ValueError('独立日线股票池无效')
    count = snapshot.get('count', 250)
    if not isinstance(count, int) or not 25 <= count <= 250:
        raise ValueError('独立日线数量无效')
    stamp = clock()
    today = stamp.date().isoformat()
    start, end = (stamp.date() - timedelta(days=550)).isoformat(), (stamp.date() - timedelta(days=1)).isoformat()
    started = timer()
    report = dict(schema='paper-independent-daily-run.v1', source=SOURCE, adjust='none', request_id=snapshot['request_id'], run_id=uuid.uuid4().hex, pool_version=snapshot['pool_version'], started_at=stamp.isoformat(), state='running', results=[], error=None)
    lock = threading.Lock()

    def persist():
        ready = sum(r['state'] == 'synced' for r in report['results'])
        report['coverage'] = dict(total=len(stocks), ready=ready, failed=len(report['results'])-ready, processed=len(report['results']))
        atomic(runtime / 'latest.json', report)

    def collect(stock):
        code = stock['code']
        try:
            remaining = min(340, snapshot.get('budget_seconds', 340)) - (timer() - started)
            if remaining < 2:
                raise TimeoutError('本轮总时限已用尽，保留旧缓存')
            data = fetch(code, start, end, min(35, snapshot.get('stock_timeout_seconds', 35), remaining))
            rows = normalize_rows(data, today, count)
            cache = dict(schema='paper-independent-daily-cache.v1', code=code, name=stock['name'], source=SOURCE, adjust='none', volume_unit='share', amount_unit='yuan', pool_version=snapshot['pool_version'], run_id=report['run_id'], received_at=clock().isoformat(), as_of=rows[-1]['date'], rows=rows, count=len(rows))
            atomic(runtime / 'cache' / (code + '.json'), cache)
            return dict(code=code, state='synced', rows=len(rows), as_of=cache['as_of'])
        except Exception as error:
            return dict(code=code, state='failed', reason=str(error)[-240:])

    persist()
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(collect, stock) for stock in stocks]
        for future in as_completed(futures):
            with lock:
                report['results'].append(future.result())
                persist()
    report['state'] = 'synced' if report['coverage']['ready'] == len(stocks) else 'partial' if report['coverage']['ready'] else 'failed'
    report['finished_at'] = clock().isoformat()
    if report['state'] == 'failed':
        report['error'] = '本轮未取得可用不复权日线；请检查服务端网络与Python依赖。未改写其他来源数据。'
    persist()
    return report


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--snapshot')
    parser.add_argument('--runtime')
    parser.add_argument('--one')
    parser.add_argument('--start')
    parser.add_argument('--end')
    args = parser.parse_args()
    if args.one:
        import re
        if not re.fullmatch(r'(00|30|60)\d{4}', args.one):
            raise ValueError('股票代码无效')
        import akshare as ak
        frame = ak.stock_zh_a_daily(symbol=('sh' if args.one.startswith('6') else 'sz')+args.one, start_date=args.start.replace('-', ''), end_date=args.end.replace('-', ''), adjust='')
        records = []
        for row in frame.to_dict('records'):
            item = {k: str(row[k])[:10] if k == 'date' else float(row[k]) for k in ['date','open','high','low','close','volume']}
            item['amount'] = None if 'amount' not in row else float(row['amount'])
            turnover = row.get('turnover')
            item['turnover'] = float(turnover) if turnover is not None and math.isfinite(float(turnover)) else None
            records.append(item)
        print(json.dumps(records, allow_nan=False))
    else:
        if not args.snapshot or not args.runtime:
            parser.error('--snapshot and --runtime are required')
        run(json.loads(Path(args.snapshot).read_text(encoding='utf-8-sig')), args.runtime)


if __name__ == '__main__':
    main()
