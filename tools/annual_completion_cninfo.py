"""复用AKShare巨潮公开数据接口的标准请求方式，补充送转到账日期并交叉核对。"""
import argparse
import collections
import importlib
import json
import threading
from concurrent.futures import ThreadPoolExecutor,wait,FIRST_COMPLETED
from datetime import datetime,timezone

import requests

from annual_completion_sources import Sources,BASE,WORK
from prepare_long_backtest import atomic,read


def collect(workers=2,limit=None,economic_differences=False):
    report=read(WORK/'corporate-actions.json')
    wanted=sorted(code for code,rows in report['actions'].items() if any(float(r['dividStocksPs'])+float(r['dividReserveToStockPs'])>0 for r in rows))
    if economic_differences:
        cross=read(WORK/'economic-crosscheck.json')
        wanted=sorted({r['code'] for r in cross['differences']+cross['errors']})
    if limit:
        wanted=wanted[:limit]
    module=importlib.import_module('akshare.stock.stock_dividend_cninfo')
    script=module._get_file_content_ths('cninfo.js')
    decoder=module.py_mini_racer.MiniRacer()
    decoder.eval(script)
    token_lock=threading.Lock()
    source=Sources()
    def one(code):
        path=WORK/'cninfo-dividends'/(code+'.json')
        existing=read(path)
        if existing and existing.get('complete'):
            return {'code':code,'status':'passed','rows':len(existing['rows'])}
        with token_lock:
            token=decoder.call('getResCode1')
        value=source.fetch('cninfo-dividends/'+code,'https://webapi.cninfo.com.cn/api/sysapi/p_sysapi1139',
            {'scode':code},'https://webapi.cninfo.com.cn/',method='POST',
            extra_headers={'Accept-Enckey':token,'Origin':'https://webapi.cninfo.com.cn','X-Requested-With':'XMLHttpRequest'})
        data=value.get('data') or {}
        if data.get('resultcode')!=200 or not isinstance(data.get('records'),list):
            raise ValueError('巨潮分红接口未返回有效数据')
        rows=data['records']
        if data.get('count')!=len(rows) or data.get('total')!=len(rows):
            raise ValueError('巨潮分红历史记录未完整返回')
        atomic(path,{'code':code,'source':value['source'],'sourceSha256':value['sha256'],
            'complete':True,'rows':rows,'fields':{'F025D':'股份到账日','F020D':'除权日','F018D':'股权登记日','F023D':'派息日'}})
        return {'code':code,'status':'passed','rows':len(rows)}
    results=[]
    iterator=iter(wanted)
    with ThreadPoolExecutor(max_workers=workers) as pool:
        pending={}
        def submit():
            code=next(iterator,None)
            if code:
                pending[pool.submit(one,code)]=code
        for _ in range(workers):
            submit()
        stop=False
        while pending:
            done,_=wait(pending,return_when=FIRST_COMPLETED)
            for future in done:
                code=pending.pop(future)
                try:
                    result=future.result()
                except (ValueError,requests.RequestException) as error:
                    result={'code':code,'status':'failed','error':str(error)[:220]}
                    policy=read(WORK/'source-policy.json',{'disabledHosts':{}})
                    stop|='webapi.cninfo.com.cn' in policy['disabledHosts']
                results.append(result)
                if not stop:
                    submit()
            if len(results)%20<len(done) or not pending:
                progress={'phase':'cninfo_economic_crosscheck' if economic_differences else 'cninfo_share_credit_dates','processed':len(results),'total':len(wanted),
                    'success':sum(r['status']=='passed' for r in results),'failed':sum(r['status']!='passed' for r in results),
                    'updatedAt':datetime.now(timezone.utc).isoformat()}
                atomic(WORK/('cninfo-economic-progress.json' if economic_differences else 'cninfo-dividend-progress.json'),progress)
                print(json.dumps(progress),flush=True)
    atomic(WORK/('cninfo-economic-collection.json' if economic_differences else 'cninfo-dividend-collection.json'),{'total':len(wanted),'results':results})
    decoder.close()


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--workers',type=int,choices=[1,2],default=2)
    parser.add_argument('--limit',type=int)
    parser.add_argument('--economic-differences',action='store_true')
    args=parser.parse_args()
    collect(args.workers,args.limit,args.economic_differences)
