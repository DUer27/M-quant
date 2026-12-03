"""补充深市未变更简称证券与北交所早期起点；不以当前简称作为历史状态。"""
from datetime import date,timedelta,datetime,timezone
from hashlib import sha256
import argparse,json,time,requests
from annual_alternate_sources import BASE,atomic
from annual_sh_st_cninfo import query_window
from annual_sh_st_sources import Client,RAW
from annual_bse_events import decode,extract

def bse2020():
    first=json.loads((BASE/'sources/bse-st-initial-2020-page0.json').read_text(encoding='utf-8'));info=extract(first['data']);records=[];pages=[];session=requests.Session()
    for page in range(info['totalPages']):
        path=BASE/'sources'/f'bse-st-initial-2020-page{page}.json'
        if path.exists():meta=json.loads(path.read_text(encoding='utf-8'))
        else:
            time.sleep(1.2);params={**first['parameters'],'page':str(page)}
            response=session.post(first['source'],data=params,headers={'User-Agent':'Mozilla/5.0','Referer':'https://www.bse.cn/disclosure/tradingtips.html'},timeout=(5,20));meta={'source':first['source'],'parameters':params,'httpStatus':response.status_code,'text':response.text,'retrievedAt':datetime.now(timezone.utc).isoformat()}
            if response.status_code in (401,403,429):atomic(BASE/'sources/bse-st-2020-blocked.json',meta);raise RuntimeError('BSE来源拒绝访问，已停止')
            response.raise_for_status();meta['data']=decode(response.text);atomic(path,meta)
        current=extract(meta['data'])
        if current['totalElements']!=info['totalElements']:raise ValueError('北交所起点分页总数变化')
        if any(not '2020-01-01'<=r['publishdate']<='2020-12-31' for r in current['content']):raise ValueError('北交所历史日期筛选未生效')
        records.extend(current['content']);pages.append({'file':str(path.relative_to(BASE)).replace('\\','/'),'rows':len(current['content']),'source':meta['source']})
    if len(records)!=info['totalElements']:raise ValueError('北交所起点分页数量不一致')
    out={'schema':'annual-bse-st-initial-events.v1','records':records,'total':len(records),'pages':pages,'complete':True};atomic(BASE/'bse-st-initial-events-2020.json',out);print(json.dumps({'bse2020InitialEvents':len(records),'complete':True}),flush=True)

def sz_old(client):
    identifiers=client.fetch('cninfo-sz-identifiers','https://www.cninfo.com.cn/new/data/szse_stock.json')['data']['stockList'];lookup={r['code']:r['orgId'] for r in identifiers}
    master=json.loads((BASE/'security-master.json').read_text(encoding='utf-8'));stocks={r['code']:r for r in master['records']};codes=['002945','002946','002952','300498'];out={'schema':'annual-sz-st-old-ipo-evidence.v1','records':[]}
    for code in codes:
        stock=stocks[code];listed=date.fromisoformat(stock['listed_date']);start=(listed-timedelta(days=20)).isoformat();end=listed.isoformat();filter=code+','+lookup[code]
        rows,pages,complete=query_window(client,start,end,'上市公告书','old-listing-sz-'+code,'sz',filter)
        if any(r['secCode']!=code for r in rows):raise ValueError('深市证券筛选未生效')
        choices=[r for r in rows if not any(t in r['announcementTitle'] for t in ['更正','补充'])]
        if not complete or not choices:raise ValueError('找不到历史上市公告：'+code)
        choices.sort(key=lambda r:('提示性公告' not in r['announcementTitle'],r['adjunctUrl'].split('/')[1]));item=choices[0]
        risk_batches=[]
        for year in (2023,2024,2025):
            risk,risk_pages,risk_complete=query_window(client,f'{year}-01-01',f'{year}-12-31','风险警示','risk-sz-'+code,'sz',filter)
            if not risk_complete:raise ValueError('历史ST补充检索未通过完整性核验')
            risk_batches.append({'year':year,'records':risk,'pages':risk_pages,'complete':True})
        if any(b['records'] for b in risk_batches):raise ValueError('深市证券出现风险警示公告，须逐条核验：'+code)
        receipt=client.fetch('listing-pdf/'+item['announcementId'],'https://static.cninfo.com.cn/'+item['adjunctUrl'],binary=True)
        out['records'].append({**item,'listedDate':stock['listed_date'],'exchange':'sz','receipt':receipt,'localPdf':str((RAW/'listing-pdf'/(item['announcementId']+'.pdf')).relative_to(BASE)).replace('\\','/'),'riskCatalog':risk_batches,'listingIndexPages':pages})
        atomic(BASE/'sz-st-old-ipo-evidence.json',out);print(json.dumps({'szHistoricalInitialStock':code,'riskAnnouncements2023to2025':0}),flush=True)

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--job',choices=['bse','sz','all'],default='all');a=p.parse_args()
    if a.job in ('bse','all'):bse2020()
    if a.job in ('sz','all'):sz_old(Client())
