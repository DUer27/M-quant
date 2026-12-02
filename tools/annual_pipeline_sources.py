"""年度补采的数据源探测；只读公开接口，原始回包另存，不改写行情。"""
from pathlib import Path
import json, socket, sys, time, uuid, importlib.util
from datetime import datetime, timezone
ROOT=Path(__file__).resolve().parents[1]
BASE=ROOT/'outputs/long-backtest/pipeline'
def atomic(path,value):
    path.parent.mkdir(parents=True,exist_ok=True)
    temp=path.with_name(path.name+'.'+uuid.uuid4().hex+'.tmp')
    temp.write_text(json.dumps(value,ensure_ascii=False,indent=2,allow_nan=False),encoding='utf-8')
    for i in range(8):
        try:
            temp.replace(path)
            return
        except PermissionError:
            if i==7: raise
            time.sleep(.05*(i+1))
def run():
    socket.setdefaulttimeout(12)
    policy={'schema':'annual-backfill-policy.v1','requestedRange':{'start':'2023-01-01','end':'2025-12-31'},
      'universe':'historical_all_a','warmupStart':'2021-01-01',
      'numericFallback':{'method':'previous_next_observation_arithmetic_mean','authorizedByUser':True,
        'afterAlternateSources':True,'preserveOriginalFiles':True,'tagEveryCell':True,
        'usesFutureData':True,'resultClassification':'exploratory_with_future_interpolation',
        'allowedFields':['open','high','low','close','volume','amount'],
        'forbiddenFields':['ipoDate','outDate','securityIdentity','tradestatus','isST','corporateActions','adjustmentFactor','priceLimitRule']},
      'stages':[{'id':x,'status':'in_progress' if i==0 else 'pending'} for i,x in enumerate(['security_master','status_actions_gaps','all_a_factors','immutable_snapshot','three_year_validation'])]}
    if not (BASE/'policy.json').exists(): atomic(BASE/'policy.json',policy)
    universe=json.loads((ROOT/'outputs/live-market-data/history-backfill/universe.json').read_text(encoding='utf-8'))
    wanted={'600849','832317','833874','833994','920305','920680','301192','301321','688287'}
    result={'time':datetime.now(timezone.utc).isoformat(),
      'selectedMaster':[s for s in universe['stocks'] if s['code'] in wanted],
      'dependencies':{m:bool(importlib.util.find_spec(m)) for m in ['baostock','akshare','pandas','numpy','requests','jqdatasdk','tushare']}}
    bse=json.loads((ROOT/'outputs/live-market-data/history-backfill/sources/bse.json').read_text(encoding='utf-8'))
    result['cachedBseColumns']=bse['columns']
    result['cachedBseSamples']=bse['rows'][:3]
    result['cachedBseMissing']=[r for r in bse['rows'] if any(str(r.get(k,'')) in {'920305','920680'} for k in bse['columns'])]
    atomic(BASE/'source-probe.json',result)
    import baostock as bs
    try:
        login=bs.login()
        if login.error_code!='0': raise ValueError('BaoStock login '+login.error_code)
        query=bs.query_stock_basic()
        rows=[]
        while query.error_code=='0' and query.next(): rows.append(dict(zip(query.fields,query.get_row_data())))
        if query.error_code!='0': raise ValueError('BaoStock master '+query.error_code)
        atomic(BASE/'sources/baostock-security-master.json',{'source':'baostock.query_stock_basic','retrievedAt':datetime.now(timezone.utc).isoformat(),'rows':rows})
        result['baostockMaster']={'count':len(rows),'selected':[r for r in rows if r.get('code','').split('.')[-1] in wanted]}
        q=bs.query_history_k_data_plus('sh.600000','date,code,open,high,low,close,preclose,volume,amount,adjustflag,tradestatus,pctChg,isST',start_date='2023-01-03',end_date='2023-01-06',frequency='d',adjustflag='3')
        bars=[]
        while q.error_code=='0' and q.next():bars.append(dict(zip(q.fields,q.get_row_data())))
        atomic(BASE/'sources/baostock-network-sample.json',{'source':'baostock.history','errorCode':q.error_code,'rows':bars})
        result['baostockHistoricalSample']={'rows':len(bars),'errorCode':q.error_code}
    except Exception as e:result['baostockError']=str(e)[:300]
    finally:
        try:bs.logout()
        except Exception:pass
    atomic(BASE/'source-probe.json',result)
    print(json.dumps(result,ensure_ascii=True))
if __name__=='__main__':run()
