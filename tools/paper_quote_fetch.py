"""Bounded live quote reads for the paper desk. No broker/order or history calls."""
import argparse
import concurrent.futures
import json
import math
import re
import sys
import time
from datetime import datetime

import requests
from intraday_probe import CHINA, parse_quote_batch, parse_sina, parse_tencent, symbol


def optional_turnover(fields):
    try:
        value = float(fields[38])
        return value if math.isfinite(value) and value >= 0 else None
    except (IndexError, TypeError, ValueError):
        return None


def fetch_provider(source, codes):
    start=time.monotonic();data=[];failures=[];attempts=[]
    with requests.Session() as session:
        session.trust_env=False
        for offset in range(0,len(codes),50):
            part=codes[offset:offset+50];url=('https://hq.sinajs.cn/list=' if source=='sina' else 'https://qt.gtimg.cn/q=')+','.join(map(symbol,part));sent=time.monotonic()
            try:
                response=session.get(url,headers={'Referer':'https://finance.sina.com.cn/','User-Agent':'Mozilla/5.0'},timeout=(2,4));response.raise_for_status();response.encoding='gb18030';received=datetime.now(CHINA)
                parsed=parse_quote_batch(parse_sina if source=='sina' else parse_tencent,response.text,part,received);data.extend(parsed['data']);failures.extend(parsed['validation_failures']);attempts.append({'count':len(part),'httpStatus':response.status_code,'requestMs':round((time.monotonic()-sent)*1000,2),'receivedAt':received.isoformat()})
                if source=='tencent':
                    records=dict(re.findall(r'v_((?:sh|sz)\d{6})="([^"\r\n]*)";',response.text))
                    for row in parsed['data']:
                        fields=records[symbol(row['code'])].split('~');row['reported_limit_candidates']={'upper':fields[47] if len(fields)>48 else None,'lower':fields[48] if len(fields)>48 else None}
                        row['turnover_pct']=optional_turnover(fields)
            except Exception as error:
                failures.extend({'code':code,'reason':'chunk '+type(error).__name__+': '+str(error)[:150]} for code in part);attempts.append({'count':len(part),'error':type(error).__name__+': '+str(error)[:180],'requestMs':round((time.monotonic()-sent)*1000,2)})
                if isinstance(error,(requests.RequestException,TimeoutError,ConnectionError)) or '429' in str(error) or '403' in str(error):break
            if len(codes)>50:time.sleep(.2)
    return {'provider':source,'receivedAt':datetime.now(CHINA).isoformat(),'requestMs':round((time.monotonic()-start)*1000,2),'data':data,'validation_failures':failures,'attempts':attempts}


def fetch_quotes(codes):
    if not isinstance(codes, list) or not 1 <= len(codes) <= 500 or len(set(codes)) != len(codes) or any(not re.fullmatch(r'(?:00|30|60)\d{4}', c) for c in codes):
        raise ValueError('当前实测通道仅支持1—500个沪深普通股票代码；科创板和北交所需另行适配')
    results = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        tasks = {pool.submit(fetch_provider, provider, codes): provider for provider in ['sina', 'tencent']}
        for task in concurrent.futures.as_completed(tasks):
            try:
                results.append(task.result())
            except Exception as error:
                results.append({'provider': tasks[task], 'error': type(error).__name__ + ': ' + str(error)[:200], 'data': []})
    return {'schema': 'paper.quote-batch.v1', 'receivedAt': datetime.now(CHINA).isoformat(), 'codes': codes, 'providers': sorted(results, key=lambda x: x['provider']), 'brokerExecutionAllowed': False}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--codes', required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(fetch_quotes(args.codes.split(',')), ensure_ascii=True, allow_nan=False))
    except Exception as error:
        print(json.dumps({'error': type(error).__name__ + ': ' + str(error)[:200]}))
        sys.exit(1)
