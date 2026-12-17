"""Read-only official TQ localhost adapter; never calls account or order APIs."""
import argparse
import json
import time
import uuid
from datetime import datetime
from pathlib import Path

import requests

from market_data_refresh import ROOT, atomic_json, read_json, refresh_lock
from tdx_probe import CHINA, market, finite

URL = 'http://127.0.0.1:17709/'
METHODS = {'get_market_snapshot_batch', 'get_stock_info_batch', 'get_more_info_batch', 'get_market_data'}


class TqError(ValueError):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = str(code) if code is not None else None
        self.permission_denied = self.code == '5' and ('L2' in message or '权限' in message)


def unpack_response(value, request_id):
    if not isinstance(value, dict) or value.get('id') != request_id:
        raise TqError('本地接口响应ID不匹配或响应格式错误')
    if value.get('error'):
        error = value['error']
        raise TqError(str(error.get('message', '本地接口调用失败')), error.get('code'))
    result = value.get('result')
    if not isinstance(result, dict):
        raise TqError('本地接口缺少result')
    if str(result.get('ErrorId')) != '0':
        raise TqError(str(result.get('Error', '客户端返回错误')), result.get('ErrorId'))
    return result


def records(result):
    value = result.get('Value')
    if not isinstance(value, dict):
        raise TqError('批量接口缺少Value数据')
    if result.get('has_more_stock_batch') is True or result.get('has_more') is True:
        raise TqError('返回仍有后续分页，本轮不能当成完整结果')
    return value


def full_code(code):
    return code + ('.SH' if market(code) else '.SZ')


def quote_record(raw, stock, info, more, received_at):
    if not isinstance(raw, dict) or str(raw.get('ErrorId', '0')) != '0':
        raise TqError('当前股票快照无效')
    prices = {dest: finite(raw[key], True) for dest, key in [('last','Now'),('previous_close','LastClose'),('open','Open'),('high','Max'),('low','Min')]}
    if prices['high'] < max(prices[k] for k in ['open','last','low']) or prices['low'] > min(prices[k] for k in ['open','last','high']):
        raise TqError('快照OHLC关系无效')
    book = {}
    for key, price_key, vol_key in [('bids','Buyp','Buyv'),('asks','Sellp','Sellv')]:
        p, v = raw.get(price_key), raw.get(vol_key)
        if not isinstance(p, list) or not isinstance(v, list) or len(p) != 5 or len(v) != 5:
            raise TqError('盘口数组不足5档')
        book[key] = [{'price': finite(a), 'volume_raw': finite(b)} for a, b in zip(p, v)]
    if book['bids'][0]['price'] and book['asks'][0]['price'] and book['bids'][0]['price'] > book['asks'][0]['price']:
        raise TqError('盘口买一高于卖一')
    date, raw_clock, source_time = None, raw.get('RefreshTime'), None
    if more.get('HqDate'):
        parsed_date = datetime.strptime(str(more['HqDate']), '%Y%m%d').date()
        if parsed_date > datetime.fromisoformat(received_at).date():
            raise TqError('行情日期超过本机日期')
        date = parsed_date.isoformat()
    if date and raw_clock:
        parsed_time = datetime.strptime(str(raw_clock).zfill(6), '%H%M%S').time()
        timestamp = datetime.combine(datetime.fromisoformat(date).date(), parsed_time, tzinfo=CHINA)
        if (timestamp - datetime.fromisoformat(received_at)).total_seconds() > 5:
            raise TqError('行情刷新时间超过本机接收时间')
        source_time = timestamp.isoformat()
    return {'code': stock['code'], 'name': stock['name'], 'market': market(stock['code']), 'source': 'tdx.local.quote',
            **prices, **book, 'volume_raw': finite(raw['Volume']), 'amount_raw': finite(raw['Amount']),
            'volume_unit': 'lot', 'amount_unit': 'ten_thousand_yuan', 'book_volume_unit': 'native_unverified',
            'volume_per_lot': finite(info['Unit'], True) if info.get('Unit') else None,
            'book_depth': min(sum(level['price'] > 0 for level in book['bids']), sum(level['price'] > 0 for level in book['asks'])),
            'source_date': date, 'source_clock_raw': raw_clock, 'source_time': source_time,
            'time_quality': 'provider_refresh_time' if source_time else 'provider_date_only' if date else 'unknown',
            'received_at': received_at, 'adjust': 'none', 'strategy_eligible': False, 'units_verified': False}


def bars_record(raw, stock, period, received_at, requested_count, reported_count=None):
    if not isinstance(raw, dict) or str(raw.get('ErrorId', '0')) != '0':
        raise TqError('当前股票K线无效')
    keys = ['Date','Time','Open','High','Low','Close','Volume','Amount']
    if any(not isinstance(raw.get(k), list) for k in keys) or not raw['Date']:
        raise TqError('K线字段为空或不是数组')
    size = len(raw['Date'])
    if any(len(raw[k]) != size for k in keys) or size > requested_count:
        raise TqError('K线数组长度不一致或超出请求上限')
    rows = {}
    for i in range(size):
        date = datetime.strptime(str(raw['Date'][i]), '%Y%m%d').date()
        if date > datetime.fromisoformat(received_at).date():
            raise TqError('K线日期超过接收日期')
        row = {k.lower(): finite(raw[k][i], True) for k in ['Open','High','Low','Close']}
        if row['high'] < max(row.values()) or row['low'] > min(row.values()):
            raise TqError('K线OHLC关系无效')
        if period == '1m':
            clock = datetime.strptime(str(raw['Time'][i]).zfill(6), '%H%M%S').time()
            stamp = datetime.combine(date, clock, tzinfo=CHINA)
            hhmm = stamp.strftime('%H:%M')
            if stamp > datetime.fromisoformat(received_at) or not ('09:30' <= hhmm <= '11:30' or '13:00' <= hhmm <= '15:00'):
                raise TqError('分钟标签超时或不在交易时段')
            key = stamp.isoformat(); row.update(time=key,closure_verified=False)
        else:
            key = date.isoformat(); row['date'] = key
        row.update(volume_shares=finite(raw['Volume'][i]), amount_yuan=finite(raw['Amount'][i]) * 10000)
        if key in rows and rows[key] != row:
            raise TqError('K线同标签内容冲突')
        rows[key] = row
    ordered = [rows[k] for k in sorted(rows)]
    if period == '1m':
        last_date = ordered[-1]['time'][:10]
        ordered = [row for row in ordered if row['time'].startswith(last_date)]
    else:
        last_date = ordered[-1]['date']
    return {'code':stock['code'],'name':stock['name'],'source':'tdx.local.minute' if period=='1m' else 'tdx.local.daily',
            'period':period,'rows':ordered,'count':len(ordered),'as_of':last_date,'received_at':received_at,
            'requested_count':requested_count,'reported_count':reported_count,'returned_count':size,
            'history_complete':False,'adjust':'none','closure_verified':False,'strategy_eligible':False,
            'note':f'请求{requested_count}条，实际返回{size}条；不补齐、不代表完整历史或正式闭合。'}


def collect(snapshot, runtime, session_factory=requests.Session, clock=lambda: datetime.now(CHINA), timer=time.monotonic):
    stocks = snapshot.get('stocks')
    if not isinstance(stocks,list) or not 1 <= len(stocks) <= 3 or len({s['code'] for s in stocks}) != len(stocks):
        raise TqError('官方客户端试验限定1—3只股票')
    codes = [full_code(s['code']) for s in stocks]
    count = snapshot.get('minute_count',240); daily_count = snapshot.get('daily_count',5)
    deadline = snapshot.get('deadline_seconds',30); timeout = snapshot.get('request_timeout_seconds',10)
    if any(isinstance(v,bool) or not isinstance(v,int) or not 1 <= v <= high for v,high in [(count,240),(daily_count,20),(deadline,30),(timeout,10)]):
        raise TqError('官方客户端试验请求预算无效')
    runtime=Path(runtime)
    with refresh_lock(runtime), session_factory() as session:
        session.trust_env=False; started=timer()
        report={'schema':'tdx-observation.v1','transport':'tq_local_http','endpoint':URL,'request_id':snapshot.get('request_id'),'run_id':uuid.uuid4().hex,
                'source_revision':snapshot['source_revision'],'pool_version':snapshot['pool_version'],'stocks':stocks,'started_at':clock().isoformat(),
                'state':'running','quotes':[],'minutes':[],'daily':[],'attempts':[{'host':'127.0.0.1','port':17709,'transport':'http','handshake':False,'checks':[]}],
                'capabilities':{'quote':'unknown','daily':'unknown','minute':'unknown'},'strategy_eligible':False,'automatic_enabled':False}
        checks=report['attempts'][0]['checks']; path=runtime/'runs'/(report['run_id']+'.json')
        def persist():
            report['coverage']={k:len(report[key]) for k,key in [('quotes','quotes'),('minutes','minutes'),('daily','daily')]};report['coverage']['total']=len(stocks)
            atomic_json(path,report);atomic_json(runtime/'latest.json',report)
        persist()
        def rpc(method,params,kind):
            if method not in METHODS:raise TqError('该方法不在只读数据接口名单中')
            item={'kind':kind,'method':method,'started_at':clock().isoformat()};checks.append(item);tick=timer()
            try:
                remaining=deadline-(timer()-started)
                if remaining<=0:raise TimeoutError('本轮取数预算已耗尽')
                req={'id':len(checks),'method':method,'params':params}
                response=session.post(URL,json=req,timeout=(min(2,remaining),min(timeout,remaining)))
                response.raise_for_status();item['raw']=response.json();item['received_at']=clock().isoformat()
                result=unpack_response(item['raw'],req['id']);item['ok']=True;report['attempts'][0]['handshake']=True
                return result,item
            except Exception as error:
                item.update(ok=False,reason=str(error)[:240],error_type=type(error).__name__,error_code=getattr(error,'code',None),permission_denied=getattr(error,'permission_denied',False))
                if isinstance(error, (requests.Timeout, TimeoutError)):
                    item['failure_kind'] = 'timeout'
                elif isinstance(error, (requests.ConnectionError, ConnectionError)):
                    item['failure_kind'] = 'connection'
                return None,item
            finally:
                item['elapsed_seconds']=round(timer()-tick,3);persist()
        metadata={}
        for key,method,fields in [('info','get_stock_info_batch',['Name','Unit','DelayMin','HSStockKind']),('more','get_more_info_batch',['HqDate','TPFlag'])]:
            result,item=rpc(method,{'stock_list':codes,'field_list':fields},key)
            try:metadata[key]=records(result) if result else {}
            except Exception as error:item.update(ok=False,reason=str(error));metadata[key]={}
        result,item=rpc('get_market_snapshot_batch',{'stock_list':codes,'field_list':[]},'quote')
        if result:
            try:
                values=records(result);item['symbol_errors']=[]
                for stock,code in zip(stocks,codes):
                    try:report['quotes'].append(quote_record(values[code],stock,metadata['info'].get(code,{}),metadata['more'].get(code,{}),item['received_at']))
                    except Exception as error:item['symbol_errors'].append({'code':stock['code'],'reason':str(error)[:180]})
                item['ok']=not item['symbol_errors']
            except Exception as error:item.update(ok=False,reason=str(error))
        report['capabilities']['quote']='permission_denied' if item.get('permission_denied') else 'available' if len(report['quotes'])==len(stocks) else 'partial' if report['quotes'] else 'unavailable';persist()
        for period,key,requested in [('1d','daily',daily_count),('1m','minute',count)]:
            result,item=rpc('get_market_data',{'stock_list':codes,'field_list':['Open','High','Low','Close','Volume','Amount'],
                          'period':period,'count':requested,'dividend_type':'none','fill_data':False},key)
            target='minutes' if key=='minute' else 'daily'
            if result:
                try:
                    values=records(result);item['symbol_errors']=[]
                    for stock,code in zip(stocks,codes):
                        try:report[target].append(bars_record(values[code],stock,period,item['received_at'],requested,result.get('KlineTotal',{}).get(code)))
                        except Exception as error:item['symbol_errors'].append({'code':stock['code'],'reason':str(error)[:180]})
                    item['ok']=not item['symbol_errors']
                except Exception as error:item.update(ok=False,reason=str(error))
            report['capabilities'][key]='permission_denied' if item.get('permission_denied') else 'available' if len(report[target])==len(stocks) else 'partial' if report[target] else 'unavailable';persist()
        complete = all(value == 'available' for value in report['capabilities'].values())
        report['state']='sample_available' if complete else 'partial' if report['quotes'] or report['daily'] or report['minutes'] else 'failed'
        if report['state'] == 'failed':
            if all(check.get('failure_kind') == 'connection' for check in checks):
                report['failure_kind'] = 'connection'
                report['error'] = '无法连接通达信 TQ 接口 127.0.0.1:17709。请在运行采集服务的电脑上启动并登录通达信官方客户端，确认已开启本机 TQ 接口后重试。'
            elif all(check.get('failure_kind') == 'timeout' for check in checks):
                report['failure_kind'] = 'timeout'
                report['error'] = '通达信 TQ 接口 127.0.0.1:17709 响应超时。请检查运行采集服务的电脑上的客户端和登录状态。'
        report['finished_at']=clock().isoformat();report['elapsed_seconds']=round(timer()-started,3)
        report['note']='官方客户端只读样本。分钟需按实际权限判断；报价缺少刷新时刻时不计算实时延迟，日线实际条数不等于请求条数。'
        persist()
        if report['quotes'] or report['daily'] or report['minutes']:atomic_json(runtime/'last-sample.json',report)
        return report


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--snapshot',required=True);parser.add_argument('--runtime',default=str(ROOT/'outputs/live-market-data/tdx-local'))
    args=parser.parse_args();result=collect(read_json(args.snapshot),Path(args.runtime))
    print(json.dumps({k:result[k] for k in ['state','coverage','capabilities','elapsed_seconds']},ensure_ascii=False))


if __name__=='__main__':main()
