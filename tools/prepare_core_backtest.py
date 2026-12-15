"""为原核心量价策略准备可追溯的小区间数据；拒绝未来成分和伪造缺口。"""
from __future__ import annotations
import argparse
import hashlib
import json
import socket
import sys
import time
import uuid
from concurrent.futures import ProcessPoolExecutor,as_completed
from datetime import datetime, timezone
from pathlib import Path
from core_backtest_factors import factor_schedule

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / 'outputs/core-backtest'
START, END, WARM = '2026-11-02', '2026-11-27', '2025-09-01'


def atomic(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + '.' + uuid.uuid4().hex + '.tmp')
    temp.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False), encoding='utf-8')
    for attempt in range(8):
        try:
            temp.replace(path)
            break
        except PermissionError:
            if attempt==7:
                raise
            time.sleep(.03*(attempt+1))


def query(method, **kwargs):
    result = method(**kwargs)
    if result.error_code != '0':
        raise ValueError(f'{method.__name__}: {result.error_code} {result.error_msg}')
    rows = []
    while result.next():
        rows.append(dict(zip(result.fields, result.get_row_data())))
    if result.error_code != '0':
        raise ValueError(f'{method.__name__}: 来源读取中断')
    return {'method':method.__name__,'parameters':kwargs,'errorCode':result.error_code,'fields':result.fields,
            'retrievedAt':datetime.now(timezone.utc).isoformat(),'rows':rows}


def membership(record, day, *, universe='csi300'):
    rows = record['rows']
    count, name = {'csi300': (300, '沪深300'), 'csi500': (500, '中证500')}[universe]
    if len(rows) != count or len({r['code'][3:] for r in rows}) != count:
        raise ValueError(f'{day}来源未返回{count}个唯一{name}成员')
    if any(not r.get('updateDate') or r['updateDate'] > day for r in rows):
        raise ValueError(f'{day}成分版本晚于请求日期，禁止用未来或当前名单回填历史')
    return {'date':day,'versionDates':sorted({r['updateDate'] for r in rows}),
            'members':sorted(rows,key=lambda r:r['code'])}


def start_source_worker():
    import baostock as bs
    socket.setdefaulttimeout(15)
    result=bs.login()
    if result.error_code!='0':
        raise ValueError('行情工作进程登录失败')


def collect_stock(symbol):
    import baostock as bs
    path=BASE/'preparation/stocks'/f'{symbol}.json'
    if path.exists():
        cached=json.loads(path.read_text(encoding='utf-8'))
        if cached.get('start')==WARM and cached.get('end')==END and cached.get('bars') and isinstance(cached.get('adjustments'),list):
            return symbol,cached
    bars=query(bs.query_history_k_data_plus,code=symbol,
               fields='date,code,open,high,low,close,preclose,volume,amount,adjustflag,tradestatus,pctChg,isST',
               start_date=WARM,end_date=END,frequency='d',adjustflag='3')
    if not bars['rows']:
        raise ValueError(symbol+'原价日线为空')
    time.sleep(.2)
    factors=query(bs.query_adjust_factor,code=symbol,start_date='1990-01-01',end_date=END)
    dividends=None
    if any(START<=r['dividOperateDate']<=END for r in factors['rows']):
        time.sleep(.2)
        dividends=query(bs.query_dividend_data,code=symbol,year='2026',yearType='operate')
    value={'start':WARM,'end':END,'bars':bars['rows'],'adjustments':factors['rows'],
           'dividends':dividends['rows'] if dividends else [],'dividendsQueried':bool(dividends),
           'evidence':{'bars':{k:v for k,v in bars.items() if k!='rows'},'adjustments':{k:v for k,v in factors.items() if k!='rows'},
                       'dividends':{k:v for k,v in dividends.items() if k!='rows'} if dividends else None}}
    atomic(path,value)
    return symbol,value


def collect_with_retry(symbol):
    import baostock as bs
    for attempt in range(3):
        try:
            return collect_stock(symbol)
        except Exception:
            if attempt==2:
                raise
            time.sleep(2*(attempt+1))
            try:
                bs.logout()
            except Exception:
                pass
            start_source_worker()


def main():
    import baostock as bs
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--probe-only',action='store_true')
    parser.add_argument('--workers',type=int,choices=[1,2,3],default=2)
    args=parser.parse_args()
    socket.setdefaulttimeout(15)
    login=bs.login()
    if login.error_code!='0':
        raise ValueError('BaoStock未成功登录：'+login.error_msg)
    try:
        path=BASE/'preparation/calendar.json'
        calendar=json.loads(path.read_text(encoding='utf-8')) if path.exists() else query(bs.query_trade_dates,start_date=WARM,end_date=END)
        days=[r['calendar_date'] for r in calendar['rows'] if r['is_trading_day']=='1']
        sessions=[d for d in days if START<=d<=END]
        atomic(BASE/'preparation/calendar.json',calendar)
        memberships={}
        for day in sessions:
            path=BASE/'preparation/membership'/f'{day}.json'
            record=json.loads(path.read_text(encoding='utf-8')) if path.exists() else query(bs.query_hs300_stocks,date=day)
            atomic(BASE/'preparation/membership'/f'{day}.json',record)
            memberships[day]=membership(record,day)
            print('历史成分',day,len(record['rows']),memberships[day]['versionDates'],flush=True)
        atomic(BASE/'preparation/memberships.json',memberships)
        print('已核验历史成分',len(sessions),'交易日；预热及运行日历',len(days),'日',flush=True)
        if args.probe_only:
            return
        basic_path=BASE/'preparation/security-master.json'
        basic=json.loads(basic_path.read_text(encoding='utf-8')) if basic_path.exists() else query(bs.query_stock_basic)
        atomic(basic_path,basic)
        benchmark_path=BASE/'preparation/benchmark.json'
        benchmark=json.loads(benchmark_path.read_text(encoding='utf-8')) if benchmark_path.exists() else query(bs.query_history_k_data_plus,code='sh.000300',
            fields='date,code,open,high,low,close,preclose,volume,amount',start_date=WARM,end_date=END,frequency='d',adjustflag='3')
        atomic(benchmark_path,benchmark)
    finally:
        bs.logout()
    symbols=sorted({r['code'] for entry in memberships.values() for r in entry['members']})
    masters={r['code']:r for r in basic['rows']}
    if any(symbol not in masters or not masters[symbol].get('ipoDate') for symbol in symbols):
        raise ValueError('证券主表未覆盖所有历史成员上市日期')
    stocks={}
    failures=[]
    with ProcessPoolExecutor(max_workers=args.workers,initializer=start_source_worker) as pool:
        tasks={pool.submit(collect_with_retry,symbol):symbol for symbol in symbols}
        for future in as_completed(tasks):
            try:
                symbol,value=future.result()
            except Exception as error:
                failures.append({'symbol':tasks[future],'reason':str(error)})
                print('来源待重试',tasks[future],flush=True)
                continue
            master=masters[symbol]
            stocks[symbol.split('.')[1]]={**value,'security':symbol,'name':master['code_name'],'ipoDate':master['ipoDate'],'outDate':master.get('outDate') or None}
            if len(stocks)%10==0:
                atomic(BASE/'preparation/status.json',{'state':'collecting','processed':len(stocks),'total':len(symbols),'lastSymbol':symbol})
                print('原价与复权因子',len(stocks),'/',len(symbols),flush=True)
    if failures:
        atomic(BASE/'preparation/status.json',{'state':'partial','processed':len(stocks),'total':len(symbols),'failures':failures})
        raise ValueError('部分证券来源失败；已保存成功记录，只需重跑失败项目：'+','.join(r['symbol'] for r in failures))
    factors,formula=factor_schedule(stocks,memberships,days,sessions,BASE/'preparation/formula',
        lambda day,count:print('原公式因子',day,count,'只',flush=True))
    data={'schema':'core-backtest-snapshot.v1','source':'baostock','strategyId':'core_volume_price_trend_v1',
          'variant':'historical_ohlcv_rank_v1','period':{'start':START,'end':END,'warmupStart':WARM},
          'calendar':days,'memberships':memberships,'stocks':stocks,'factors':factors,'formula':formula,'benchmark':benchmark['rows'],
          'availabilityModel':'日线收盘后18:30重建可见；只取决策日及以前的量价和除权因子。成分来源版本日不得晚于决策日。未证明供应商原始逐条发布时间。'}
    payload=json.dumps(data,ensure_ascii=False,sort_keys=True,separators=(',',':'),allow_nan=False)
    digest=hashlib.sha256(payload.encode()).hexdigest()
    directory=BASE/'snapshots'/digest
    directory.mkdir(parents=True,exist_ok=True)
    (directory/'data.json').write_text(payload,encoding='utf-8')
    manifest={'snapshotId':digest,'sha256':digest,'period':data['period'],'stocks':len(stocks),'sessions':len(sessions),'universe':'csi300',
              'strategyId':data['strategyId'],'variant':data['variant'],'formula':formula,'createdAt':datetime.now(timezone.utc).isoformat()}
    atomic(directory/'manifest.json',manifest)
    atomic(BASE/'latest-snapshot.json',manifest)
    atomic(BASE/'preparation/status.json',{'state':'ready','processed':len(stocks),'total':len(stocks),'snapshotId':digest})
    print(json.dumps(manifest,ensure_ascii=False),flush=True)


if __name__=='__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    main()
