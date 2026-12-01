"""修复年度证券主表并保留代码沿革证据；不改写原始主表和行情。"""
from pathlib import Path
import json, re, inspect, sys, time, uuid, hashlib, argparse
from datetime import datetime, timezone
ROOT=Path(__file__).resolve().parents[1]
BASE=ROOT/'outputs/long-backtest/pipeline'
def read(p,default=None):
    return json.loads(p.read_text(encoding='utf-8-sig')) if p.exists() else default
def atomic(p,v):
    p.parent.mkdir(parents=True,exist_ok=True)
    q=p.with_name(p.name+'.'+uuid.uuid4().hex+'.tmp')
    q.write_text(json.dumps(v,ensure_ascii=False,indent=2,allow_nan=False),encoding='utf-8')
    for i in range(8):
        try:q.replace(p);return
        except PermissionError:
            if i==7:raise
            time.sleep(.04*(i+1))
def collect_bse():
    import requests,akshare as ak
    info={'adapter':inspect.getsource(ak.stock_info_bj_name_code),'possibleAdapters':[n for n in dir(ak) if 'bj' in n and any(k in n for k in ['info','delist','code'])]}
    (BASE/'sources').mkdir(parents=True,exist_ok=True)
    (BASE/'sources/akshare-bse-adapter.txt').write_text(info['adapter'],encoding='utf-8')
    original=requests.sessions.Session.request
    captures=[]
    def capture(session,*args,**kwargs):
        kwargs.setdefault('timeout',(5,12))
        response=original(session,*args,**kwargs)
        captures.append({'url':response.url,'status':response.status_code,'text':response.text})
        atomic(BASE/'sources/bse-http-responses.json',captures)
        return response
    requests.sessions.Session.request=capture
    try:
        frame=ak.stock_info_bj_name_code()
        info['columns']=list(frame.columns)
        info['rows']=json.loads(frame.to_json(orient='records',date_format='iso',force_ascii=False))
        atomic(BASE/'sources/bse-current.json',info)
    except Exception as e:info['error']=str(e)[:300];atomic(BASE/'sources/bse-current.json',info)
    finally:requests.sessions.Session.request=original
    print(json.dumps({'possibleAdapters':info['possibleAdapters'],'rows':len(info.get('rows',[])),'error':info.get('error'),'httpCaptures':len(captures)},ensure_ascii=True),flush=True)
def build():
    old=read(ROOT/'outputs/live-market-data/history-backfill/universe.json')
    source=read(BASE/'sources/baostock-security-master.json')
    if not source:raise ValueError('先取得BaoStock原始证券主表')
    sources={'legacy':{'path':'outputs/live-market-data/history-backfill/universe.json','sha256':hashlib.sha256((ROOT/'outputs/live-market-data/history-backfill/universe.json').read_bytes()).hexdigest()},
             'baostock':{'path':'outputs/long-backtest/pipeline/sources/baostock-security-master.json','sha256':hashlib.sha256((BASE/'sources/baostock-security-master.json').read_bytes()).hexdigest()}}
    records={r['code']:{**r,'historicalCodes':[r['code']],'evidence':[{'source':r.get('metadata_source'),'kind':'cached_exchange_or_legacy'}]} for r in old['stocks']}
    repairs,conflicts=[],[]
    for row in source['rows']:
        symbol=row.get('code','');parts=symbol.split('.')
        if len(parts)!=2 or row.get('type')!='1':continue
        exchange,code=parts
        if not ((exchange=='sh' and re.fullmatch('6[0-9]{5}',code)) or (exchange=='sz' and re.fullmatch('[03][0-9]{5}',code))):continue
        previous=records.get(code,{})
        if previous and previous.get('listed_date') and row.get('ipoDate') and previous['listed_date']!=row['ipoDate']:
            conflicts.append({'code':code,'field':'listed_date','legacy':previous['listed_date'],'baostock':row['ipoDate']})
        records[code]={**previous,'code':code,'exchange':exchange,'name':row['code_name'],
            'listed_date':row.get('ipoDate') or previous.get('listed_date'),
            'delisted_date':row.get('outDate') or previous.get('delisted_date'),
            'status':'delisted' if row.get('outDate') else 'listed','metadata_source':'baostock.query_stock_basic',
            'historicalCodes':previous.get('historicalCodes',[code]),
            'evidence':previous.get('evidence',[])+[{'source':sources['baostock']['path'],'security':symbol}]}
        if previous.get('listed_date') is None and row.get('ipoDate'):repairs.append({'code':code,'listed_date':row['ipoDate'],'delisted_date':row.get('outDate') or None})
    # 转板旧证券与沪深已上市证券的关系必须有逐条证据，先列候选，不以名称相同自动合并。
    transfer_candidates=[]
    for old_code,new_code in [('832317','688287'),('833874','301192'),('833994','301321')]:
        if old_code in records and new_code in records:
            transfer_candidates.append({'oldCode':old_code,'newCode':new_code,'oldName':records[old_code]['name'],'newName':records[new_code]['name'],
                'newListingDate':records[new_code]['listed_date'],'verified':False,'requiredEvidence':'北交所转板终止上市或新交易所转板上市公告'})
    target=[r for r in records.values() if (not r.get('listed_date') or r['listed_date']<='2025-12-31') and (not r.get('delisted_date') or r['delisted_date']>='2023-01-01')]
    missing=[{'code':r['code'],'name':r['name']} for r in target if not r.get('listed_date')]
    value={'schema':'annual-security-master.v1','createdAt':datetime.now(timezone.utc).isoformat(),'targetRange':{'start':'2023-01-01','end':'2025-12-31'},
       'sources':sources,'records':sorted(records.values(),key=lambda r:r['code']),'targetCodes':sorted(r['code'] for r in target),
       'repairs':repairs,'lifecycleConflicts':conflicts,'transferCandidates':transfer_candidates,'unresolvedListingDates':missing,
       'historicalCodeMappingVerified':False,'complete':False}
    atomic(BASE/'security-master.json',value)
    print(json.dumps({'records':len(records),'targetStocks':len(target),'repairs':repairs,'lifecycleConflicts':conflicts[:15],
        'missingListingDates':missing,'transferCandidates':transfer_candidates},ensure_ascii=True),flush=True)
if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--fetch-bse',action='store_true');a=p.parse_args()
    build()
    if a.fetch_bse:collect_bse()
