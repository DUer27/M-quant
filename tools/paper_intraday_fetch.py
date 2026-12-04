"""Single-symbol minute observation. Does not touch accounts or historical caches."""
import argparse
from datetime import datetime
import json
import re
import sys

import requests
from intraday_probe import CHINA, parse_sina_minutes, parse_minutes, symbol


def fetch_minutes(code, provider, session_factory=requests.Session, clock=lambda: datetime.now(CHINA)):
    if not re.fullmatch(r'(00|30|60)\d{4}', code) or provider not in ('sina', 'eastmoney'):
        raise ValueError('股票代码或分钟来源无效')
    with session_factory() as session:
        session.trust_env = False
        if provider == 'sina':
            response = session.get('https://quotes.sina.cn/cn/api/jsonp_v2.php/=/CN_MarketDataService.getKLineData', params={'symbol': symbol(code), 'scale': '1', 'ma': 'no', 'datalen': '300'}, headers={'Referer': 'https://finance.sina.com.cn/', 'User-Agent': 'Mozilla/5.0'}, timeout=(2, 5))
        else:
            response = session.get('https://push2his.eastmoney.com/api/qt/stock/trends2/get', params={'secid': ('1.' if code.startswith('6') else '0.') + code, 'ndays': '1', 'iscr': '0', 'fields1': 'f1,f2,f3', 'fields2': 'f51,f52,f53,f54,f55,f56,f57,f58'}, timeout=(2, 5))
        response.raise_for_status()
        received = clock()
        parsed = parse_sina_minutes(response.text, code, received) if provider == 'sina' else parse_minutes(response.json().get('data'), code, received)
        if any(row['time'][:10] != received.date().isoformat() for row in parsed['rows']):
            raise ValueError('来源未返回今日分钟数据，不能用旧交易日代替')
        return {'schema': 'paper.intraday-observation.v1', 'code': code, 'provider': provider, 'source': parsed['source'], 'adjust': 'none', 'receivedAt': received.isoformat(), 'sourceTime': parsed['source_time'], 'closureVerified': False, 'rows': parsed['rows']}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--code', required=True)
    parser.add_argument('--provider', choices=['sina', 'eastmoney'], required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(fetch_minutes(args.code, args.provider), ensure_ascii=True, allow_nan=False))
    except Exception as error:
        print(json.dumps({'error': '来源未返回可验证的今日分钟数据', 'kind': type(error).__name__}, ensure_ascii=True))
        sys.exit(1)
