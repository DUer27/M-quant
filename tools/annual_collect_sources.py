"""全A年度第二阶段：公开源日线状态与批量分红，限并发、可断点恢复。"""
from pathlib import Path
from concurrent.futures import ProcessPoolExecutor,ThreadPoolExecutor,wait,FIRST_COMPLETED
from datetime import datetime,timezone
import argparse,json,gzip,hashlib,time,socket,uuid,os
ROOT=Path(__file__).resolve().parents[1];BASE=ROOT/'outputs/long-backtest/pipeline'
START,END='2022-12-30','2025-12-31'
FIELDS='date,code,preclose,tradestatus,isST'
def atomic(path,value):
    path.parent.mkdir(parents=True,exist_ok=True);p=path.with_name(path.name+'.'+uuid.uuid4().hex+'.tmp')
    p.write_text(json.dumps(value,ensure_ascii=False,indent=2,allow_nan=False),encoding='utf-8')
    for i in range(8):
        try:p.replace(path);return
        except PermissionError:
            if i==7:raise
            time.sleep(.04*(i+1))
def read(path,default=None):return json.loads(path.read_text(encoding='utf-8-sig')) if path.exists() else default
def assert_source_enabled():
    policy=read(BASE/"source-access-policy.json",{})
    if "baostock" in policy.get("disabled",{}):
        raise RuntimeError("BaoStock已被禁用：来源拒绝访问。仅可复用已有缓存，不得重试或绕过。")

def init_worker():
    assert_source_enabled()
    import baostock as bs
    socket.setdefaulttimeout(12)
    login=bs.login()
    if login.error_code!='0':raise RuntimeError('BaoStock登录失败：'+login.error_code)
def collect(stock):
    import baostock as bs
    code=stock['code'];symbol=stock['exchange']+'.'+code
    path=BASE/'raw/baostock'/(code+'.json.gz')
    if path.exists():
        with gzip.open(path,'rt',encoding='utf-8') as stream:cached=json.load(stream)
        if cached.get('requestedStart','9999')<=START and cached.get('requestedEnd','')>=END and cached.get('code')==symbol and cached.get('errorCode')=='0' and cached.get('rows'):
            return {'code':code,'state':'reused','rows':len(cached['rows']),'file':str(path.relative_to(ROOT)).replace('\\','/')}
    errors=[]
    for attempt in range(2):
        try:
            q=bs.query_history_k_data_plus(symbol,FIELDS,start_date=START,end_date=END,frequency='d',adjustflag='3')
            rows=[]
            while q.error_code=='0' and q.next():rows.append(dict(zip(q.fields,q.get_row_data())))
            if q.error_code!='0':raise ValueError('来源错误码：'+q.error_code)
            if not rows:raise ValueError('来源未返回目标证券历史日线')
            if any(r.get('code')!=symbol or not START<=r.get('date','')<=END for r in rows):raise ValueError('返回证券或日期越界')
            value={'schema':'annual-baostock-raw.v1','source':'baostock.query_history_k_data_plus','code':symbol,
                'requestedStart':START,'requestedEnd':END,'retrievedAt':datetime.now(timezone.utc).isoformat(),
                'errorCode':q.error_code,'fields':q.fields,'rows':rows}
            payload=json.dumps(value,ensure_ascii=False,separators=(',',':'),allow_nan=False).encode('utf-8')
            path.parent.mkdir(parents=True,exist_ok=True);temp=path.with_name(path.name+'.'+uuid.uuid4().hex+'.tmp')
            temp.write_bytes(gzip.compress(payload,compresslevel=5));temp.replace(path)
            return {'code':code,'state':'downloaded','rows':len(rows),'sha256':hashlib.sha256(payload).hexdigest(),
                'file':str(path.relative_to(ROOT)).replace('\\','/')}
        except Exception as e:
            errors.append(str(e)[:250])
            try:bs.logout();time.sleep(.3);bs.login()
            except Exception:pass
    return {'code':code,'state':'failed','errors':errors}
def dividends():
    import requests
    root=BASE/'raw/dividends';root.mkdir(parents=True,exist_ok=True)
    endpoint='https://datacenter-web.eastmoney.com/api/data/v1/get'
    common={'reportName':'RPT_SHAREBONUS_DET','columns':'ALL','filter':"(EX_DIVIDEND_DATE>='2021-01-01')(EX_DIVIDEND_DATE<='2025-12-31')",
        'pageSize':'500','sortColumns':'EX_DIVIDEND_DATE,SECURITY_CODE,REPORT_DATE','sortTypes':'1,1,1','source':'WEB','client':'WEB'}
    def page(number):
        path=root/(str(number)+'.json')
        if path.exists():
            value=read(path)
            if value.get('parameters',{}).get('filter')==common['filter'] and value.get('data',{}).get('success'):return value['data']
        response=requests.get(endpoint,params={**common,'pageNumber':str(number)},headers={'User-Agent':'Mozilla/5.0'},timeout=(5,18))
        response.raise_for_status();value=response.json()
        if not value.get('success') or not isinstance((value.get('result') or {}).get('data'),list):raise ValueError('分红批量接口无有效数据')
        atomic(path,{'source':response.url,'parameters':{**common,'pageNumber':number},'retrievedAt':datetime.now(timezone.utc).isoformat(),'data':value})
        return value
    first=page(1);pages=first['result']['pages'];rows=first['result']['data']
    with ThreadPoolExecutor(max_workers=3) as pool:
        for value in pool.map(page,range(2,pages+1)):rows.extend(value['result']['data'])
    if len(rows)!=first['result']['count']:raise ValueError('分红批量分页计数不一致，未宣称完整')
    result={'source':'eastmoney.RPT_SHAREBONUS_DET','filter':common['filter'],'rows':rows,'pages':pages,
        'completePagination':True,'note':'来源包含金额、登记日和除权日；派息日、送转上市日缺失时另查，不能直接用除权日冒充'}
    atomic(BASE/'dividends-bulk.json',result)
    print(json.dumps({'phase':'dividends','rows':len(rows),'pages':pages,'bseRows':sum(str(r.get('SECUCODE','')).endswith('.BJ') for r in rows)},ensure_ascii=True),flush=True)
    return result
def run(workers=3,limit=None):
    assert_source_enabled()
    master=read(BASE/'security-master.json')
    if not master or master.get('complete') is not True:raise ValueError('必须先完成证券主表阶段')
    stocks=[r for r in master['records'] if r['code'] in set(master['targetCodes']) and r['exchange'] in ['sh','sz']]
    if limit:stocks=stocks[:limit]
    print(json.dumps({'phase':'status_actions_gaps','totalShSz':len(stocks),'bse':sum(r['exchange']=='bj' and r['code'] in master['targetCodes'] for r in master['records']),'pid':os.getpid()},ensure_ascii=True),flush=True)
    receipts=[];failures=[];pool=ProcessPoolExecutor(max_workers=workers,initializer=init_worker)
    pending={};iterator=iter(stocks);started=time.monotonic()
    def submit_one():
        try:stock=next(iterator)
        except StopIteration:return False
        future=pool.submit(collect,stock);pending[future]=(stock,time.monotonic());return True
    try:
        for _ in range(workers):submit_one()
        while pending:
            done,_=wait(pending,timeout=5,return_when=FIRST_COMPLETED)
            if not done:
                overdue=[(f,s,t) for f,(s,t) in pending.items() if time.monotonic()-t>90]
                if overdue:raise TimeoutError('单证券任务超过90秒：'+','.join(s['code'] for _,s,_ in overdue))
                continue
            for future in done:
                stock,_=pending.pop(future)
                try:receipt=future.result()
                except Exception as e:receipt={'code':stock['code'],'state':'failed','errors':[str(e)[:250]]}
                receipts.append(receipt)
                if receipt['state']=='failed':failures.append(receipt)
                submit_one()
            if len(receipts)%20<len(done) or not pending:
                state={'phase':'status_actions_gaps','state':'collecting','processed':len(receipts),'total':len(stocks),
                    'downloaded':sum(r['state']=='downloaded' for r in receipts),'reused':sum(r['state']=='reused' for r in receipts),
                    'failed':len(failures),'rows':sum(r.get('rows',0) for r in receipts),'elapsedSeconds':round(time.monotonic()-started,1),'recentFailures':failures[-8:]}
                atomic(BASE/'collection-status.json',state);print(json.dumps(state,ensure_ascii=True),flush=True)
            if len(receipts)>=20 and len(failures)>=10 and len(failures)>len(receipts)*.5:raise RuntimeError('来源连续失败较多，停止当前批次，已成功记录可断点复用')
    finally:
        if pending:
            for process in (getattr(pool,'_processes',{}) or {}).values():process.terminate()
        pool.shutdown(wait=not pending,cancel_futures=True)
        atomic(BASE/'collection-receipts.json',receipts)
    return receipts
if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--workers',type=int,choices=[1,2,3,4,5,6],default=3);p.add_argument('--limit',type=int);p.add_argument('--only',choices=['dividends','quotes','all'],default='all');a=p.parse_args()
    try:
        if a.only in ['dividends','all']:dividends()
        if a.only in ['quotes','all']:run(a.workers,a.limit)
    except Exception as e:
        atomic(BASE/'collection-error.json',{'error':str(e),'time':datetime.now(timezone.utc).isoformat()});raise
