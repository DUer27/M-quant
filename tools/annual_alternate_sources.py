"""有界验证替代公开来源，并如实更新已停止的旧采集状态。"""
from pathlib import Path
from datetime import datetime, timezone
from io import BytesIO
import gzip, json, time, uuid, hashlib, argparse
ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / 'outputs/long-backtest/pipeline'

def atomic(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    temp.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False), encoding='utf-8')
    temp.replace(path)

def reconcile():
    codes, rows, invalid = [], 0, []
    for path in sorted((BASE/'raw/baostock').glob('*.json.gz')):
        try:
            with gzip.open(path, 'rt', encoding='utf-8') as stream: value = json.load(stream)
            if value.get('errorCode') == '0' and value.get('rows'):
                codes.append(path.name.split('.')[0]); rows += len(value['rows'])
            else: invalid.append(path.name)
        except Exception as error: invalid.append({'file':path.name, 'error':str(error)[:120]})
    master = json.loads((BASE/'security-master.json').read_text(encoding='utf-8-sig'))
    targets = set(master['targetCodes'])
    shsz = {row['code'] for row in master['records'] if row['code'] in targets and row['exchange'] in ('sh','sz')}
    state = {'phase':'status_actions_gaps', 'state':'switching_source', 'updatedAt':datetime.now(timezone.utc).isoformat(),
             'sourceStates':{'baostock':{'state':'disabled_access_denied','errorCode':'10001011','reason':'来源明确拒绝访问，停止请求，保留成功缓存'}},
             'successfulCachedStocks':len(codes), 'cachedRows':rows, 'remainingShSzStocks':len(shsz-set(codes)),
             'totalShSz':len(shsz), 'targetStocks':len(targets), 'invalidCacheFiles':invalid, 'canRunBacktest':False}
    atomic(BASE/'collection-status.json',state)
    atomic(BASE/'source-access-policy.json',{'schema':'annual-source-access-policy.v1', 'disabled':{'baostock':{'reason':'10001011 access denied','retryAllowed':False}},'minimumRequestIntervalSeconds':1,'consecutiveFailureCircuitBreaker':3})
    print(json.dumps({'reconciled':state},ensure_ascii=True),flush=True)

def probe():
    import requests
    import pandas as pd
    session = requests.Session()
    headers = {'User-Agent':'Mozilla/5.0'}
    jobs = [('szse-short-name-history','https://www.szse.cn/api/report/ShowReport', {'SHOWTYPE':'xlsx','CATALOGID':'SSGSGMXX','TABKEY':'tab2'}, 'https://www.szse.cn/market/stock/changename/index.html')]
    endpoint = 'https://datacenter-web.eastmoney.com/api/data/v1/get'
    common = {'reportName':'RPT_CUSTOM_SUSPEND_DATA_INTERFACE','columns':'ALL','pageSize':'3','pageNumber':'1','sortColumns':'DATETIME,SECURITY_CODE','sortTypes':'1,1','source':'WEB','client':'WEB'}
    for name, filt in [('em-suspension-20230103',"(MARKET=\"全部\")(DATETIME='2023-01-03')"),('em-suspension-20250506',"(MARKET=\"全部\")(DATETIME='2025-05-06')"),('em-suspension-three-year',"(MARKET=\"全部\")(DATETIME>='2023-01-01')(DATETIME<='2025-12-31')")]:
        jobs.append((name,endpoint,{**common,'filter':filt},'https://data.eastmoney.com/tfpxx/'))
    jobs.append(('sse-name-history-page','https://www.sse.com.cn/assortment/stock/list/name/',{},'https://www.sse.com.cn/'))
    summaries=[]
    for name,url,params,referer in jobs:
        path=BASE/'sources'/(name+'.json')
        record={'id':name,'source':url,'parameters':params,'retrievedAt':datetime.now(timezone.utc).isoformat()}
        try:
            response=session.get(url,params=params,headers={**headers,'Referer':referer},timeout=(6,22))
            record['httpStatus']=response.status_code
            response.raise_for_status()
            if name.startswith('szse'):
                df=pd.read_excel(BytesIO(response.content),dtype=str).fillna('')
                records=df.to_dict('records'); record.update(columns=list(df.columns),rows=records,sha256=hashlib.sha256(response.content).hexdigest())
                (BASE/'sources'/(name+'.xlsx')).write_bytes(response.content)
                summary={'id':name,'rows':len(records),'columns':list(df.columns),'sample':records[:3]}
            elif 'eastmoney' in url:
                value=response.json();record['data']=value; result=value.get('result') or {}
                summary={'id':name,'success':value.get('success'),'message':value.get('message'),'count':result.get('count'),'pages':result.get('pages'),'sample':result.get('data',[])[:3]}
            else:
                response.encoding='utf-8';record['text']=response.text
                summary={'id':name,'status':response.status_code,'preview':response.text[:200]}
        except Exception as error:
            record['error']=str(error)[:300];summary={'id':name,'error':record['error']}
        atomic(path,record);summaries.append(summary);print(json.dumps(summary,ensure_ascii=True),flush=True);time.sleep(1)
    atomic(BASE/'alternative-source-probe.json',{'results':summaries,'complete':False,'note':'探测结果不代表全量历史状态已完整'})

if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--probe',action='store_true');args=parser.parse_args()
    reconcile()
    if args.probe: probe()