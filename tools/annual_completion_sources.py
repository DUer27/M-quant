"""全A整段收尾公开来源：有界请求、断点缓存、拒绝访问立即停止。"""
import argparse
import ast
import hashlib
import json
import time
import threading
from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

import requests

from prepare_long_backtest import ROOT, atomic, read

BASE = ROOT/'outputs/long-backtest/pipeline'
WORK = BASE/'completion'


class Sources:
    def __init__(self):
        self.local = threading.local()
        self.last = 0.
        self.failures = {}
        self.rate_lock = threading.Lock()

    def fetch(self, name, url, params=None, referer=None, binary=False, method='GET', extra_headers=None, form=False):
        host = urlsplit(url).hostname
        policy = read(WORK/'source-policy.json', {'disabledHosts': {}})
        if host in policy['disabledHosts'] or host == 'static.sse.com.cn' or 'baostock' in host:
            raise ValueError('来源已禁用，禁止重试：'+host)
        path = WORK/'sources'/(name+'.json')
        existing = read(path)
        if (existing and existing.get('parameters') == (params or {}) and existing.get('httpStatus') == 200
                and (not binary or existing.get('binaryFile') and (WORK/existing['binaryFile']).exists())):
            return existing
        with self.rate_lock:
            policy = read(WORK/'source-policy.json', {'disabledHosts': {}})
            if host in policy['disabledHosts']:
                raise ValueError('来源已禁用，禁止重试：'+host)
            delay = 1.05-(time.monotonic()-self.last)
            if delay > 0:
                time.sleep(delay)
            self.last = time.monotonic()
        value = {'source': url, 'parameters': params or {}, 'retrievedAt': datetime.now(timezone.utc).isoformat()}
        try:
            if not hasattr(self.local,'session'):
                self.local.session=requests.Session()
            response = self.local.session.request(method, url, params=None if form else params, data=params if form else None, headers={'User-Agent': 'Mozilla/5.0',
                'Referer': referer or 'https://'+host+'/', **(extra_headers or {})}, timeout=(6, 20))
            value.update(source=response.url, httpStatus=response.status_code,
                         sha256=hashlib.sha256(response.content).hexdigest())
            if binary and response.status_code == 200 and response.content.startswith((b'PK', b'\xd0\xcf\x11\xe0', b'%PDF')):
                suffix='.pdf' if response.content.startswith(b'%PDF') else '.xlsx' if response.content.startswith(b'PK') else '.xls'
                target = path.with_suffix(suffix)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(response.content)
                value['binaryFile'] = str(target.relative_to(WORK)).replace('\\', '/')
            else:
                value['text'] = response.text
                try:
                    value['data'] = response.json()
                except ValueError:
                    pass
            atomic(path, value)
            if any(token in value.get('text','') for token in ('EO_Bot_Ssid','__tst_status','denied by bot','C3VK=')):
                policy['disabledHosts'][host]={'reason':'javascript_bot_challenge','retryAllowed':False,
                    'detectedAt':value['retrievedAt']}
                atomic(WORK/'source-policy.json',policy)
                raise ValueError('来源返回访问验证，停止且不执行挑战脚本：'+host)
            if response.status_code in (401, 403, 429):
                policy['disabledHosts'][host] = {'httpStatus': response.status_code, 'retryAllowed': False,
                    'detectedAt': value['retrievedAt']}
                atomic(WORK/'source-policy.json', policy)
            response.raise_for_status()
            if binary and not value.get('binaryFile'):
                raise ValueError('来源没有返回预期文件，禁止把错误页作为证据')
            self.failures[host] = 0
        except requests.RequestException as error:
            self.failures[host] = self.failures.get(host, 0)+1
            if self.failures[host] >= 3:
                policy['disabledHosts'][host] = {'reason': 'three_consecutive_failures', 'retryAllowed': False}
                atomic(WORK/'source-policy.json', policy)
            value['error'] = str(error)[:300]
            atomic(path, value)
            raise
        return value


def probe(extended=False, discover=False):
    sources = Sources()
    jobs = [
        ('corporate-main', 'https://datacenter-web.eastmoney.com/api/data/v1/get',
         {'reportName': 'RPT_F10_DIVIDEND_MAIN', 'columns': 'ALL', 'pageSize': '3', 'pageNumber': '1',
          'filter': '(SECURITY_CODE="600000")'}),
        ('szse-suspension-page', 'https://www.szse.cn/disclosure/deal/public/suspend/index.html', {}),
        ('szse-suspension-api', 'https://www.szse.cn/api/report/ShowReport/data',
         {'SHOWTYPE': 'JSON', 'CATALOGID': '1801', 'TABKEY': 'tab2', 'txtBeginDate': '2025-03-12', 'txtEndDate': '2025-03-12', 'PAGENO': '1'}),
        ('tencent-002647-conflict', 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get',
         {'param': 'sz002647,day,2025-03-10,2025-03-14,320,'}),
        ('tencent-002087-conflict', 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get',
         {'param': 'sz002087,day,2024-06-10,2024-06-14,320,'}),
    ]
    if extended:
        jobs = [
            ('szse-home', 'https://www.szse.cn/', {}),
            ('eastmoney-bonus-page', 'https://emweb.securities.eastmoney.com/PC_HSF10/BonusFinancing/Index', {'type': 'web', 'code': 'SH600000'}),
            ('corporate-securities-api', 'https://datacenter.eastmoney.com/securities/api/data/v1/get',
             {'reportName': 'RPT_F10_DIVIDEND_MAIN', 'columns': 'ALL', 'pageSize': '3', 'pageNumber': '1',
              'filter': '(SECUCODE="600000.SH")', 'source': 'HSF10', 'client': 'PC'}),
            ('sse-halt-boundary', 'https://query.sse.com.cn/commonSoaQuery.do',
             {'sqlId': 'GW_PL_JYTS_TFPXX', 'isPagination': 'true', 'pageHelp.pageSize': '10', 'pageHelp.pageNo': '1',
              'productCode': '600038', 'keyWords': '', 'startStopDate': '20230109', 'endStopDate': '20230109'}),
            ('sse-after-boundary', 'https://query.sse.com.cn/commonSoaQuery.do',
             {'sqlId': 'GW_PL_JYTS_TFPXX', 'isPagination': 'true', 'pageHelp.pageSize': '10', 'pageHelp.pageNo': '1',
              'productCode': '600038', 'keyWords': '', 'startStopDate': '20230110', 'endStopDate': '20230110'}),
        ]
    if discover:
        jobs = [
            ('szse-stock-suspend-page', 'https://www.szse.cn/disclosure/deal/stock/suspend/index.html', {}),
            ('szse-header', 'https://www.szse.cn/common/header/index.html', {}),
            ('sina-sharebonus', 'https://vip.stock.finance.sina.com.cn/corp/go.php/vISSUE_ShareBonus/stockid/300001.phtml', {}),
            ('eastmoney-bonus-js', 'https://emweb.securities.eastmoney.com/PC_HSF10/Content/js/new/BonusFinancing.js', {'v': '1.0.2.3052'}),
        ]
    for name, url, params in jobs:
        try:
            value = sources.fetch(name, url, params)
            data = value.get('data')
            print(json.dumps({'id': name, 'status': value.get('httpStatus'),
                              'preview': data if data is not None else value['text'][:500]}, ensure_ascii=True)[:6000], flush=True)
        except (ValueError, requests.RequestException) as error:
            print(json.dumps({'id': name, 'error': str(error)[:250]}, ensure_ascii=True), flush=True)


def dividend_main():
    sources = Sources()
    common = {'reportName': 'RPT_F10_DIVIDEND_MAIN', 'columns': 'ALL', 'pageSize': '500',
        'filter': "(EX_DIVIDEND_DATE>='2021-01-01')(EX_DIVIDEND_DATE<='2025-12-31')",
        'sortColumns': 'EX_DIVIDEND_DATE,SECURITY_CODE,NOTICE_DATE', 'sortTypes': '1,1,1', 'source': 'HSF10', 'client': 'PC'}
    url = 'https://datacenter.eastmoney.com/securities/api/data/v1/get'
    rows, receipts, count, pages = [], [], None, 1
    page = 1
    while page <= pages:
        value = sources.fetch('dividend-main/p'+str(page), url, {**common, 'pageNumber': str(page)})
        data = value.get('data') or {}
        result = data.get('result') or {}
        if data.get('success') is not True or not isinstance(result.get('data'), list):
            raise ValueError('派息日期批量来源未返回有效结果')
        if count is None:
            count, pages = result['count'], result['pages']
        elif count != result['count'] or pages != result['pages']:
            raise ValueError('派息批量分页计数变化')
        current = result['data']
        if any(not '2021-01-01' <= str(r.get('EX_DIVIDEND_DATE', ''))[:10] <= '2025-12-31' for r in current):
            raise ValueError('派息批量日期筛选未生效')
        rows.extend(current)
        receipts.append({'page': page, 'sha256': value['sha256'], 'rows': len(current), 'source': value['source']})
        atomic(WORK/'dividend-main-progress.json', {'processedPages': page, 'pages': pages, 'rows': len(rows), 'expectedRows': count})
        print(json.dumps({'phase': 'cash_payment_dates', 'page': page, 'pages': pages, 'rows': len(rows), 'expected': count}), flush=True)
        page += 1
    if len(rows) != count or len({json.dumps(r, sort_keys=True) for r in rows}) != count:
        raise ValueError('派息批量记录重复或缺失')
    atomic(WORK/'dividend-main.json', {'schema': 'annual-dividend-payment-source.v1', 'rows': rows,
        'receipts': receipts, 'completePagination': True, 'count': count, 'source': url, 'reportName': common['reportName']})


def navigation():
    import re
    sources = Sources()
    value = sources.fetch('szse-navigation', 'https://www.szse.cn/application/publicindex/header/index.html')
    text = value['text']
    try:
        text = text.encode('latin1').decode('utf-8')
    except (ValueError, UnicodeError):
        pass
    for match in list(re.finditer('交易备忘',text))[:2]:
        print(json.dumps({'snippet': text[max(0,match.start()-250):match.start()+180]}, ensure_ascii=True))
    value = sources.fetch('szse-halt-page', 'https://www.szse.cn/disclosure/notice/temp/index.html')
    text = value['text']
    print(json.dumps({'scripts': re.findall(r'changeVertion\(([^)]+)\)',text),
        'catalogs': re.findall(r'CATALOGID.{0,120}', text),
        'ajaxCalls': [text[max(0,m.start()-80):m.start()+180] for m in list(re.finditer('report|catalog|temp|js\x27',text))[-18:]]}, ensure_ascii=True))
    value = sources.fetch('szse-memo-page', 'https://www.szse.cn/disclosure/memo/index.html')
    text = value['text']
    print(json.dumps({'id': 'memo', 'scripts': re.findall(r'changeVertion\(([^)]+)\)',text),
        'catalogs': re.findall(r'CATALOGID.{0,150}', text),
        'keySnippets': [text[max(0,m.start()-120):m.start()+220] for m in list(re.finditer('report|catalog|CATALOG|1815|1801|queryParam',text))[-10:]]}, ensure_ascii=True))
    value = sources.fetch('szse-memo-report', 'https://www.szse.cn/api/report/ShowReport/data',
        {'SHOWTYPE': 'JSON', 'CATALOGID': '1798'})
    data = value.get('data') or []
    print(json.dumps({'id': 'memo-report', 'tabs': [{'metadata': r.get('metadata'), 'sample': r.get('data', [])[:3]} for r in data]}, ensure_ascii=True)[:18000])


def bonus_listings():
    """仅获取确有送转事件的证券历史表，按除权日匹配红股上市日；不假设等于除权日。"""
    import io
    import pandas as pd
    master = read(BASE/'security-master.json')
    targets = set(master['targetCodes'])
    aliases = {r['oldCode']: r['newCode'] for r in master['aliases']}
    rows = read(BASE/'dividends-bulk.json')['rows']
    wanted = sorted({aliases.get(r['SECURITY_CODE'], r['SECURITY_CODE']) for r in rows
        if aliases.get(r['SECURITY_CODE'], r['SECURITY_CODE']) in targets
        and float(r.get('BONUS_IT_RATIO') or 0) > 0})
    sources, receipts, errors = Sources(), [], []
    stock_map = {r['code']: r for r in master['records']}
    for index, code in enumerate(wanted):
        stock = stock_map[code]
        symbol = code
        if stock['exchange'] == 'bj':
            symbol = next((c for c in stock.get('historicalCodes', []) if not c.startswith('920')), code)
        try:
            value = sources.fetch('bonus-listings/'+code,
                'https://vip.stock.finance.sina.com.cn/corp/go.php/vISSUE_ShareBonus/stockid/'+symbol+'.phtml')
            tables = pd.read_html(io.StringIO(value['text']))
            table = next((frame for frame in tables if any('红股上市日' in str(col) for col in frame.columns)), None)
            if table is None:
                raise ValueError('未找到含红股上市日的分红表')
            table.columns = [str(col[-1]) if isinstance(col, tuple) else str(col) for col in table.columns]
            records = json.loads(table.to_json(orient='records', force_ascii=False))
            atomic(WORK/'bonus-listings'/(code+'.json'), {'code': code, 'source': value['source'],
                'sourceSha256': value['sha256'], 'columns': list(table.columns), 'rows': records})
            receipts.append({'code': code, 'rows': len(records)})
        except (ValueError, requests.RequestException) as error:
            errors.append({'code': code, 'error': str(error)[:180]})
            if isinstance(error, requests.HTTPError) and error.response.status_code in (401,403,429):
                break
        if (index+1) % 10 == 0 or index+1 == len(wanted):
            status = {'phase': 'bonus_listing_dates', 'processed': index+1, 'total': len(wanted), 'success': len(receipts), 'failures': len(errors)}
            atomic(WORK/'bonus-listing-progress.json', status)
            print(json.dumps(status), flush=True)
    atomic(WORK/'bonus-listing-collection.json', {'total': len(wanted), 'receipts': receipts, 'errors': errors})


def szse_halts(probe_only=False):
    source = Sources()
    common = {'SHOWTYPE': 'JSON', 'CATALOGID': '1798', 'TABKEY': 'tab1',
              'txtKsrq': '2009-01-01', 'txtZzrq': '2025-12-31', 'PAGESIZE': '500'}
    rows, receipts, page, pages, total = [], [], 1, 1, None
    while page <= pages:
        value = source.fetch('szse-halts/p'+str(page), 'https://www.szse.cn/api/report/ShowReport/data',
            {**common, 'PAGENO': str(page)}, 'https://www.szse.cn/disclosure/memo/index.html')
        reports = value.get('data')
        if not isinstance(reports, list) or len(reports) != 1:
            raise ValueError('深交所停复牌报告结构无效')
        report = reports[0]
        meta, current = report['metadata'], report.get('data', [])
        if total is None:
            total, pages = meta['recordcount'], meta['pagecount']
        if total != meta['recordcount'] or pages != meta['pagecount'] or meta['pageno'] != page:
            raise ValueError('深交所停复牌分页计数变化')
        if any(not '2009-01-01' <= r.get('tpkssj', '')[:10] <= '2025-12-31' for r in current):
            raise ValueError('深交所停复牌历史日期筛选未生效')
        if probe_only:
            print(json.dumps({'total': total, 'pages': pages, 'pageSize': meta['pagesize'], 'sample': current[:4], 'conditions': meta['conditions']}, ensure_ascii=True))
            return
        rows.extend(current)
        receipts.append({'page': page, 'sha256': value['sha256'], 'rows': len(current)})
        if page % 10 == 0 or page == pages:
            status = {'phase': 'szse_halt_intervals', 'processed': page, 'total': pages, 'rows': len(rows), 'expectedRows': total}
            atomic(WORK/'szse-halt-progress.json', status)
            print(json.dumps(status), flush=True)
        page += 1
    if len(rows) != total:
        raise ValueError('深交所停复牌记录缺页')
    atomic(WORK/'szse-halts.json', {'schema': 'annual-szse-halt-source.v1', 'completePagination': True,
        'parameters': common, 'rows': rows, 'total': total, 'receipts': receipts})


def szse_halts_export():
    import pandas as pd
    sources = Sources()
    params = {'SHOWTYPE': 'xlsx', 'CATALOGID': '1798', 'TABKEY': 'tab1',
              'txtKsrq': '2009-01-01', 'txtZzrq': '2025-12-31'}
    value = sources.fetch('szse-halts-export', 'https://www.szse.cn/api/report/ShowReport', params,
        'https://www.szse.cn/disclosure/memo/index.html', binary=True)
    path = WORK/value['binaryFile']
    frame = pd.read_excel(path, dtype=str).fillna('')
    print(json.dumps({'rows': len(frame), 'columns': list(frame.columns), 'sample': frame.head(3).to_dict('records')}, ensure_ascii=True))
    expected = read(WORK/'sources/szse-halts/p1.json')['data'][0]['metadata']['recordcount']
    if len(frame) != expected:
        raise ValueError('深交所导出行数与JSON报告计数不一致')
    atomic(WORK/'szse-halts-export.json', {'source': value['source'], 'sourceSha256': value['sha256'],
        'columns': list(frame.columns), 'rows': frame.to_dict('records'), 'expectedRows': expected, 'complete': True})


def adjustment_probe():
    sources = Sources()
    for symbol in ('sh600000','sz000001','bj920680'):
        try:
            value = sources.fetch('adjustment-probe/'+symbol,
                'https://finance.sina.com.cn/realstock/company/'+symbol+'/hfq.js')
            print(json.dumps({'symbol':symbol,'text':value['text'][:1600]},ensure_ascii=True))
        except (ValueError, requests.RequestException) as error:
            print(json.dumps({'symbol':symbol,'error':str(error)[:200]}))


def adjustments(workers=2):
    import math
    master = read(BASE/'security-master.json')
    targets = set(master['targetCodes'])
    stocks = sorted((r for r in master['records'] if r['code'] in targets), key=lambda r:r['code'])
    source, errors, completed = Sources(), [], []
    def collect_one(stock):
        code = stock['code']
        target = WORK/'adjustments'/(code+'.json')
        cached = read(target)
        if cached and cached.get('code') == code and cached.get('verified'):
            return {'code':code,'ok':True,'reused':True}
        symbol = stock['exchange']+code
        try:
            value = read(WORK/'sources/adjustment-probe'/(symbol+'.json'))
            if not value:
                value = source.fetch('adjustments/'+code,
                    'https://finance.sina.com.cn/realstock/company/'+symbol+'/hfq.js')
            text = value['text']
            if not text.lstrip().startswith('var '+symbol+'hfq='):
                raise ValueError('复权来源证券身份不符')
            payload, _ = json.JSONDecoder().raw_decode(text.split('=',1)[1].lstrip())
            if not isinstance(payload.get('data'),list) or payload.get('total') != len(payload['data']) or not payload['data']:
                raise ValueError('复权来源缺失或记录数不符')
            rows, seen, previous = [], {}, 1.
            for raw in sorted(payload['data'],key=lambda r:r['d']):
                day = raw['d']
                datetime.fromisoformat(day)
                factor = float(raw['f'])
                if not math.isfinite(factor) or factor <= 0 or day in seen:
                    raise ValueError('复权因子无效或日期重复')
                seen[day] = factor
                if day > '2025-12-31':
                    continue
                if abs(factor-previous) > max(1.,abs(previous))*1e-12:
                    rows.append({'code':stock['exchange']+'.'+code,'dividOperateDate':day,
                        'backAdjustFactor':str(raw['f']),'source':'sina.hfq_factor', 'availableAt':day+'T09:00:00+08:00'})
                previous = factor
            atomic(target, {'code':code,'source':value['source'],'sourceSha256':value['sha256'],
                'verified':True,'sourceRows':payload['total'],'rows':rows,
                'policy':'只保留2025年末及以前实际变动的累计后复权因子；IPO基准不冒充公司行动'})
            return {'code':code,'ok':True,'reused':False}
        except (KeyError,ValueError,requests.RequestException) as error:
            return {'code':code,'ok':False,'error':str(error)[:250],
                'stop': isinstance(error,requests.HTTPError) and error.response.status_code in (401,403,429) or '来源已禁用' in str(error)}
    processed=0
    iterator=iter(stocks)
    with ThreadPoolExecutor(max_workers=workers) as pool:
        pending={}
        def submit():
            stock=next(iterator,None)
            if stock is not None:
                pending[pool.submit(collect_one,stock)]=stock['code']
        for _ in range(workers):
            submit()
        stop=False
        while pending:
            done,_=wait(pending,return_when=FIRST_COMPLETED)
            for future in done:
                code=pending.pop(future)
                try:
                    result=future.result()
                except Exception as error:
                    result={'code':code,'ok':False,'error':str(error)[:250],'stop':True}
                processed+=1
                if result['ok']:
                    completed.append(code)
                else:
                    errors.append(result)
                    stop|=result.get('stop',False)
                if not stop:
                    submit()
            if processed%25<len(done) or not pending:
                status={'phase':'historical_adjustment_factors','processed':processed,'total':len(stocks),
                    'completed':len(completed),'failed':len(errors),'workers':workers,'minimumRequestIntervalSeconds':1.05,
                    'updatedAt':datetime.now(timezone.utc).isoformat()}
                atomic(WORK/'adjustment-progress.json',status)
                print(json.dumps(status),flush=True)
    atomic(WORK/'adjustment-collection.json',{'total':len(stocks),'completed':len(completed),'errors':errors,
        'status':'passed' if len(completed)==len(stocks) else 'partial'})


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--extended', action='store_true')
    parser.add_argument('--dividends', action='store_true')
    parser.add_argument('--discover', action='store_true')
    parser.add_argument('--navigation', action='store_true')
    parser.add_argument('--bonus-listings', action='store_true')
    parser.add_argument('--szse-halts', action='store_true')
    parser.add_argument('--szse-probe', action='store_true')
    parser.add_argument('--szse-export', action='store_true')
    parser.add_argument('--adjustment-probe', action='store_true')
    parser.add_argument('--adjustments', action='store_true')
    parser.add_argument('--workers',type=int,choices=[1,2,3],default=2)
    args = parser.parse_args()
    if args.dividends:
        dividend_main()
    elif args.navigation:
        navigation()
    elif args.bonus_listings:
        bonus_listings()
    elif args.szse_halts or args.szse_probe:
        szse_halts(args.szse_probe)
    elif args.szse_export:
        szse_halts_export()
    elif args.adjustment_probe:
        adjustment_probe()
    elif args.adjustments:
        adjustments(args.workers)
    else:
        probe(args.extended, args.discover)
