"""Supplement published paper bars with dated CSI 300 members, trading flags and adjustments."""
import hashlib
import json
import math
import re
import socket
import sys
import time
from concurrent.futures import ProcessPoolExecutor, as_completed
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from prepare_core_backtest import atomic, membership, query, start_source_worker

ROOT = Path(__file__).resolve().parents[1]
RUNTIME = ROOT / 'outputs/live-market-data'
BASE = RUNTIME / 'paper-screen-sync'
CST = timezone(timedelta(hours=8))
FORMAT = 'paper.screen-reference.v1'


def read(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def digest(data):
    return hashlib.sha256(data).hexdigest()


def progress(state, **extra):
    atomic(BASE / 'status.json', dict(state=state, updatedAt=datetime.now(CST).isoformat(), **extra))


def check_stock(stock, symbol, start, end):
    bars = stock['bars']
    if not bars or stock['security'] != symbol or stock['start'] != start or stock['end'] != end:
        raise ValueError(symbol+' 交易状态查询区间无效')
    last = ''
    for row in bars:
        if not (start <= row['date'] <= end and row['date'] > last and row['code'] == symbol
                and row['adjustflag'] == '3' and row['tradestatus'] in ('0','1') and row['isST'] in ('0','1')):
            raise ValueError(symbol+' 缺少逐日交易状态或日期无效')
        last = row['date']
    for key in ('bars','adjustments'):
        record = stock['evidence'][key]
        params = record['parameters']
        if (record['errorCode'] != '0' or params['code'] != symbol or params['end_date'] != end
                or params['start_date'] != (start if key=='bars' else '1990-01-01')):
            raise ValueError(symbol+' 交易状态或复权证据不足')
    dates = set()
    for event in stock['adjustments']:
        day = date.fromisoformat(event['dividOperateDate']).isoformat()
        factor = float(event['backAdjustFactor'])
        if day > end or day in dates or event['code'] != symbol or not math.isfinite(factor) or factor <= 0:
            raise ValueError(symbol+' 复权记录无效')
        dates.add(day)
    return stock


def collect(symbol, start, end):
    import baostock as bs
    for attempt in range(3):
        try:
            status = query(bs.query_history_k_data_plus, code=symbol,
                           fields='date,code,open,high,low,close,volume,amount,adjustflag,tradestatus,isST',
                           start_date=start, end_date=end, frequency='d', adjustflag='3')
            time.sleep(.16)
            # Normal sessions use only the published paper bars. Keep the actual
            # non-trading session records when the paper feed omits suspensions.
            for row in status['rows']:
                if row['tradestatus'] != '0':
                    for key in ('open','high','low','volume','amount'):
                        del row[key]
            factors = query(bs.query_adjust_factor, code=symbol, start_date='1990-01-01', end_date=end)
            time.sleep(.16)
            stock = dict(security=symbol, start=start, end=end, bars=status.pop('rows'),
                         adjustments=factors.pop('rows'), evidence=dict(bars=status, adjustments=factors))
            return check_stock(stock, symbol, start, end)
        except Exception:
            if attempt==2:
                raise
            time.sleep(2)
            try:
                bs.logout()
            except Exception:
                pass
            start_source_worker()


def plan(pub, calendar, now, core_end):
    if pub['schema'] != 'mquant.paper-daily-records.v1' or not pub['codes']:
        raise ValueError('缺少模拟盘日K发布回执')
    end = pub['target']
    if end not in calendar or calendar != sorted(set(calendar)) or end > now.date().isoformat():
        raise ValueError('模拟盘发布日不在已闭合交易日内')
    if end == now.date().isoformat() and (now.hour, now.minute) < (18, 30):
        raise ValueError('等待收盘后18:30')
    dates = [d for d in calendar if d <= end]
    sessions = [d for d in dates[-20:] if d > core_end]
    if not sessions:
        return [], None
    return sessions, dates[max(0, dates.index(sessions[0])-240)]


def main():
    import baostock as bs
    pub = read(RUNTIME / 'paper-market/daily-records.json')
    calendar_file = RUNTIME / 'calendar.json'
    calendar = read(calendar_file)['dates']
    core = ROOT/'outputs/core-backtest/latest-snapshot.json'
    core_end = read(core)['period']['end'] if core.exists() else ''
    sessions, start = plan(pub, calendar, datetime.now(CST), core_end)
    if not sessions:
        progress('current', target=pub['target'])
        return
    end = sessions[-1]
    progress('collecting', target=end, processed=0, total=0)
    socket.setdefaulttimeout(15)
    connected = False
    memberships = {}
    try:
        for day in reversed(sessions):
            path = BASE/'members'/f'{day}.json'
            if path.exists():
                record = read(path)
            else:
                for attempt in range(3):
                    try:
                        if not connected:
                            start_source_worker()
                            connected = True
                        record = query(bs.query_hs300_stocks, date=day)
                        break
                    except Exception:
                        if attempt==2:
                            raise
                        time.sleep(2)
                        connected = False
            if record['parameters'].get('date') != day or record['errorCode'] != '0':
                raise ValueError(day+' 成分查询回执无效')
            entry = membership(record, day)
            if any(not re.fullmatch(r'(?:sh|sz)\.\d{6}', m['code']) for m in entry['members']):
                raise ValueError(day+' 非法成分代码')
            entry['retrievedAt'] = record['retrievedAt']
            memberships[day] = entry
            if not path.exists():
                atomic(path,record)
                time.sleep(.18)
            print('成分', day, entry['versionDates'],flush=True)
    finally:
        if connected:
            bs.logout()
    symbols = sorted({row['code'] for entry in memberships.values() for row in entry['members']})
    cache = BASE / 'staging' / end
    stocks, failures, todo = {}, [], []
    for symbol in symbols:
        try:
            data = read(cache / (symbol+'.json'))
            if any(row['tradestatus']=='0' and 'open' not in row for row in data['bars']):
                raise ValueError('停牌记录待补')
            stocks[symbol[3:]] = check_stock(data, symbol, start, end)
        except (OSError, ValueError, TypeError, KeyError):
            todo.append(symbol)
    total = len(symbols)
    print('窗口', start, end, '交易日',len(sessions),'证券',total,'待补',len(todo),flush=True)
    progress('collecting', target=end, processed=len(stocks), total=total)
    if todo:
        with ProcessPoolExecutor(max_workers=3, initializer=start_source_worker) as pool:
            tasks = {pool.submit(collect, symbol, start, end): symbol for symbol in todo}
            for future in as_completed(tasks):
                symbol = tasks[future]
                try:
                    stock = future.result()
                    atomic(cache / (symbol+'.json'), stock)
                    stocks[symbol[3:]] = stock
                except Exception as exc:
                    failures.append([symbol, str(exc)[:160]])
                done = len(stocks)+len(failures)
                if done % 10 == 0 or done == total:
                    progress('collecting', target=end, processed=done, total=total, failed=len(failures))
                    print(done, '/',total,'失败',len(failures),flush=True)
    if failures:
        raise ValueError('补充数据未完成，保留旧版本。'+str(failures[:3]))
    for day in sessions:
        count = sum(any(b['date']==day for b in stocks[m['code'][3:]]['bars'])
                    for m in memberships[day]['members'])
        if count < 80:
            for stock in stocks.values():
                if stock['bars'][-1]['date'] < day:
                    (cache / (stock['security']+'.json')).unlink(missing_ok=True)
            raise ValueError(day+' 上游交易状态尚未就绪')
    snapshot = dict(schema=FORMAT, source='baostock', period=dict(start=sessions[0], end=end, warmupStart=start),
                    universe=dict(id='csi300', expectedMemberCount=300), memberships=memberships, stocks=stocks)
    payload = json.dumps(snapshot, ensure_ascii=False, separators=(',',':'), sort_keys=True, allow_nan=False).encode()
    key = digest(payload)
    dest = BASE / 'snapshots' / (key+'.json')
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix('.tmp')
    tmp.write_bytes(payload)
    tmp.replace(dest)
    if digest(dest.read_bytes()) != key or read(calendar_file)['dates'] != calendar or read(RUNTIME/'paper-market/daily-records.json')['target'] != end:
        raise ValueError('同步期间日历、快照或日K发布版本发生变化，请重试')
    atomic(BASE/'manifest.json', dict(schema=FORMAT, snapshotId=key, period=snapshot['period'],
                                    createdAt=datetime.now(CST).isoformat(), stocks=total))
    progress('ready', target=end, processed=total, total=total, snapshotId=key)
    print('已同步', end, total, flush=True)


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    try:
        main()
    except Exception as error:
        progress('failed', error=str(error)[:300])
        raise
