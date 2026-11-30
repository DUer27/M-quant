"""Acquire a small, immutable BaoStock sample for an independent engine validation strategy."""
from __future__ import annotations
import hashlib
import json
import socket
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEST = ROOT / 'outputs/short-backtest/snapshots'
SYMBOLS = {'sz.000001': '平安银行', 'sh.600000': '浦发银行', 'sh.600036': '招商银行'}
START, END, WARM = '2026-11-02', '2026-11-27', '2026-10-01'


def fetch():
    import baostock as bs
    socket.setdefaulttimeout(15)
    evidence = {}
    def query(key, method, **kwargs):
        result = method(**kwargs)
        if result.error_code != '0':
            raise ValueError(f'{key}: {result.error_code} {result.error_msg}')
        rows = []
        while result.next():
            rows.append(dict(zip(result.fields, result.get_row_data())))
        if result.error_code != '0':
            raise ValueError(f'{key}: 来源读取中断')
        evidence[key] = {'method': method.__name__, 'parameters': kwargs, 'fields': result.fields,
                         'rows': rows, 'retrieved_at': datetime.now(timezone.utc).isoformat()}
        print(key, len(rows), flush=True)
        return rows
    login = bs.login()
    if login.error_code != '0':
        raise ValueError('BaoStock登录失败：' + login.error_msg)
    try:
        calendar = query('calendar', bs.query_trade_dates, start_date=WARM, end_date=END)
        stocks = {}
        for symbol, name in SYMBOLS.items():
            bars = query('daily_' + symbol, bs.query_history_k_data_plus, code=symbol,
                         fields='date,code,open,high,low,close,preclose,volume,amount,adjustflag,tradestatus,pctChg,isST',
                         start_date=WARM, end_date=END, frequency='d', adjustflag='3')
            dividends = query('dividend_' + symbol, bs.query_dividend_data, code=symbol, year='2026', yearType='operate')
            adjustments = query('adjustment_' + symbol, bs.query_adjust_factor, code=symbol, start_date=WARM, end_date=END)
            basic = query('basic_' + symbol, bs.query_stock_basic, code=symbol)
            stocks[symbol] = {'name': name, 'bars': bars, 'dividends': dividends, 'adjustments': adjustments, 'basic': basic}
        benchmark = query('benchmark', bs.query_history_k_data_plus, code='sh.000300',
                          fields='date,code,open,high,low,close,preclose,volume,amount,pctChg',
                          start_date=WARM, end_date=END, frequency='d', adjustflag='3')
    finally:
        bs.logout()
    data = {'schema':'short-backtest-snapshot.v1','source':'baostock','period':{'start':START,'end':END,'warmupStart':WARM},
            'universe':{'kind':'fixed_validation_basket','symbols':list(SYMBOLS),'historicalIndexMembership':False},
            'calendar':[r['calendar_date'] for r in calendar if r['is_trading_day']=='1'],
            'stocks':stocks,'benchmark':benchmark,'evidence':evidence}
    payload = json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)
    snapshot_id = hashlib.sha256(payload.encode()).hexdigest()
    directory = DEST / snapshot_id
    directory.mkdir(parents=True, exist_ok=True)
    (directory/'data.json').write_text(payload, encoding='utf-8')
    manifest = {'snapshotId':snapshot_id,'sha256':snapshot_id,'relativeFile':str((directory/'data.json').relative_to(ROOT)),
                'period':data['period'],'source':'baostock','stocks':list(SYMBOLS),'createdAt':datetime.now(timezone.utc).isoformat()}
    (directory/'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding='utf-8')
    DEST.parent.mkdir(parents=True, exist_ok=True)
    temporary = DEST.parent/'latest-snapshot.json.tmp'
    temporary.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding='utf-8')
    temporary.replace(DEST.parent/'latest-snapshot.json')
    print(json.dumps(manifest, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    if sys.stdout:
        sys.stdout.reconfigure(encoding='utf-8')
    fetch()
