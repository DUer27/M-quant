"""补充实际上市起点的证券简称事实，避免以今天简称回填新股历史。"""
from calendar import monthrange
from datetime import date,timedelta,datetime,timezone
from hashlib import sha256
from collections import defaultdict
import json,argparse,re
from annual_alternate_sources import BASE,atomic
from annual_sh_st_sources import Client,RAW
from annual_sh_st_cninfo import query_window

def collect(client):
    master=json.loads((BASE/'security-master.json').read_text(encoding='utf-8'));targets=set(master['targetCodes']);stocks={r['code']:r for r in master['records'] if r['code'] in targets and r['exchange']=='sh' and r['listed_date']>='2023-01-01'}
    path=BASE/'st-listing-announcements.json';out=json.loads(path.read_text(encoding='utf-8')) if path.exists() else {'schema':'annual-st-listing-announcements.v1','batches':{},'candidates':{}}
    months=[(2022,12)]+[(y,m) for y in (2023,2024,2025) for m in range(1,13)]
    for y,m in months:
        key=f'sh-{y}-{m:02d}'
        if out['batches'].get(key,{}).get('complete'):continue
        start=f'{y}-{m:02d}-01';end=f'{y}-{m:02d}-{monthrange(y,m)[1]}'
        rows,pages,complete=query_window(client,start,end,'上市公告书','listing-sh')
        for r in rows:
            code=r['secCode'];published=r['adjunctUrl'].split('/')[1]
            if code not in stocks:continue
            if date.fromisoformat(published)<=date.fromisoformat(stocks[code]['listed_date'])<=date.fromisoformat(published)+timedelta(days=15):out['candidates'][r['announcementId']]={**r,'listedDate':stocks[code]['listed_date'],'exchange':'sh'}
        out['batches'][key]={'records':len(rows),'pages':pages,'complete':complete};out['updatedAt']=datetime.now(timezone.utc).isoformat();atomic(path,out)
        print(json.dumps({'stage':'initial_listing_sources','batch':key,'targetCandidates':len(out['candidates'])}),flush=True)
    by_code=defaultdict(list)
    for r in out['candidates'].values():by_code[r['secCode']].append(r)
    selected=[]
    for code,rows in by_code.items():
        rows=[r for r in rows if not any(t in r['announcementTitle'] for t in ('更正','补充','撤销'))]
        if rows:
            rows.sort(key=lambda r:('提示性公告' not in r['announcementTitle'],r['adjunctUrl'].split('/')[1]));selected.append(rows[0])
    out.update(selected=selected,targetStocks=len(stocks),missingStocks=sorted(set(stocks)-set(by_code)));atomic(path,out)
    return out

def download(client):
    path=BASE/'st-listing-announcements.json';out=json.loads(path.read_text(encoding='utf-8'));records=[]
    for i,row in enumerate(out['selected']):
        identifier=row['announcementId'];receipt=client.fetch('listing-pdf/'+identifier,'https://static.cninfo.com.cn/'+row['adjunctUrl'],binary=True)
        records.append({**row,'receipt':receipt,'localPdf':str((RAW/'listing-pdf'/(identifier+'.pdf')).relative_to(BASE)).replace('\\','/')})
        if (i+1)%10==0 or i+1==len(out['selected']):
            atomic(BASE/'st-listing-pdf-manifest.json',{'schema':'annual-st-listing-pdfs.v1','records':records,'downloaded':len(records),'total':len(out['selected']),'complete':len(records)==len(out['selected'])});print(json.dumps({'stage':'initial_listing_pdfs','downloaded':len(records),'total':len(out['selected'])}),flush=True)

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--job',choices=['index','pdfs','all'],default='index');a=p.parse_args();client=Client()
    if a.job in ('index','all'):collect(client)
    if a.job in ('pdfs','all'):download(client)
