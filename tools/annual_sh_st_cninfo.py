"""巨潮公开披露源：补充公告索引与发行人PDF，不绕过被拒绝的来源。"""
from calendar import monthrange
from datetime import date,timedelta,datetime,timezone
from hashlib import sha256
import argparse,json,re
from annual_alternate_sources import BASE,atomic
from annual_sh_st_sources import Client,RAW
from annual_sh_st_announcements import QUERIES
URL='https://www.cninfo.com.cn/new/hisAnnouncement/query'

def normalized_title(value):return re.sub(r'[\s：:，,。\.、（）()《》“”"\-]','',re.sub('<[^>]+>','',value))

def query_window(client,start,end,keyword,label,plate='sh',stock=''):
    """先按日期拆到单页；单日超30条时才分页，并校验重复页与行数。"""
    pages=[];items=[];total=None;page=1;digests=set()
    while True:
        params={'pageNum':str(page),'pageSize':'30','column':'sse' if plate=='sh' else 'szse','tabName':'fulltext','plate':plate,'stock':stock,'searchkey':keyword,'secid':'','category':'','trade':'','seDate':start+'~'+end,'sortName':'code','sortType':'asc','isHLtitle':'false'}
        name=f'cninfo-windows/{label}-{start}-{end}-p{page:03d}'
        meta=client.fetch(name,URL,params,'POST');data=meta.get('data') or {}
        if not isinstance(data.get('totalAnnouncement'),int):raise ValueError('公告窗口未返回有效总数：'+name)
        if total is None:total=data['totalAnnouncement']
        elif data['totalAnnouncement']!=total:raise ValueError('公告窗口分页总数变化：'+name)
        current=data.get('announcements') or []
        digest=sha256(json.dumps(current,sort_keys=True,ensure_ascii=True).encode()).hexdigest()
        if page>1 and digest in digests:raise ValueError('接口返回重复页，已停止：'+name)
        digests.add(digest)
        pages.append({'file':str((RAW/(name+'.json')).relative_to(BASE)).replace('\\','/'),'sha256':sha256(meta.get('text','').encode()).hexdigest(),'rows':len(current),'reportedTotal':total})
        if page==1 and total>30 and start<end:
            left=date.fromisoformat(start);right=date.fromisoformat(end);middle=left+(right-left)//2
            a,ap,ac=query_window(client,start,middle.isoformat(),keyword,label,plate,stock)
            b,bp,bc=query_window(client,(middle+timedelta(days=1)).isoformat(),end,keyword,label,plate,stock)
            return a+b,pages+ap+bp,ac and bc and len(a)+len(b)==total
        items.extend(current)
        if page>max(1,(total+29)//30):raise ValueError('公告页数超出声明总数：'+name)
        if not data.get('hasMore'):break
        if not current:raise ValueError('公告中间页为空：'+name)
        page+=1
    unique={(r['secCode'],r['announcementId'],r['adjunctUrl']):r for r in items}
    return list(unique.values()),pages,len(items)==total and len(unique)==total

def index(client,years):
    path=BASE/'sh-st-cninfo-index.json'
    out=json.loads(path.read_text(encoding='utf-8')) if path.exists() else {'schema':'annual-sh-cninfo-index.v1','batches':{},'complete':False}
    for year in years:
        for month in range(1,13):
            start=f'{year}-{month:02d}-01';end=f'{year}-{month:02d}-{monthrange(year,month)[1]}'
            for query,keyword in QUERIES.items():
                key=f'{year}-{month:02d}-{query}'
                previous=out['batches'].get(key)
                if previous and previous.get('complete') and previous.get('windowValidated'):continue
                rows,pages,complete=query_window(client,start,end,keyword,query)
                for item in rows:
                    code=item['secCode'];published=str(item.get('adjunctUrl','')).split('/')[1]
                    if not code.startswith(('6','9')) or not start<=published<=end:raise ValueError('巨潮查询日期或沪市板块筛选未生效')
                    if keyword not in normalized_title(item['announcementTitle']):raise ValueError('巨潮关键词筛选未生效')
                out['batches'][key]={'start':start,'end':end,'keyword':keyword,'total':len(rows),'records':rows,'pages':pages,'complete':complete,'windowValidated':True}
                required={f'{y}-{m:02d}-{q}' for y in (2023,2024,2025) for m in range(1,13) for q in QUERIES}
                done={k for k,b in out['batches'].items() if b.get('complete') and b.get('windowValidated')}
                out.update(complete=required.issubset(done),completedBatches=len(required.intersection(done)),requiredBatches=len(required),updatedAt=datetime.now(timezone.utc).isoformat())
                atomic(path,out)
                print(json.dumps({'source':'cninfo','batch':key,'rows':len(rows),'windowComplete':complete,'completedBatches':out['completedBatches'],'requiredBatches':len(required)}),flush=True)
    return out

def candidate_kind(title):
    title=normalized_title(title)
    if '风险警示' in title:
        if any(x in title for x in ('可能','申请','进展','风险提示','专项','核查','自查','独立意见','核查意见','问询','实施情况')):return 'non_effective_risk_notice'
        if any(x in title for x in ('实施','撤销','继续','叠加')):return 'risk_state_candidate'
        return 'risk_unclassified'
    if '简称' in title:
        if '拟' in title or '申请' in title or '议案' in title:return 'proposed_name_change'
        if '取消' in title and ('标识' in title or '标志' in title):return 'non_st_special_marker'
        if '变更' in title:return 'name_change_candidate'
    if '退市整理' in title:
        if '风险提示' in title or '交易的提示' in title or '交易期间' in title:return 'delisting_progress_notice'
        return 'delisting_phase_candidate'
    return 'other'

def download(client):
    manifest=json.loads((BASE/'sh-st-cninfo-index.json').read_text(encoding='utf-8'));unique={r['announcementId']:r for b in manifest['batches'].values() for r in b['records']}
    candidates=[r for r in unique.values() if candidate_kind(r['announcementTitle']) in ('risk_state_candidate','risk_unclassified','name_change_candidate','delisting_phase_candidate')]
    candidates.sort(key=lambda r:(r['adjunctUrl'].split('/')[1],r['secCode'],r['announcementId']))
    output=[]
    try:
        for i,row in enumerate(candidates):
            item={**row,'candidateKind':candidate_kind(row['announcementTitle'])};identifier=row['announcementId'];url='https://static.cninfo.com.cn/'+row['adjunctUrl']
            receipt=client.fetch('cninfo-pdf/'+identifier,url,binary=True)
            output.append({**item,'receipt':receipt,'localPdf':str((RAW/'cninfo-pdf'/(identifier+'.pdf')).relative_to(BASE)).replace('\\','/')})
            if (i+1)%10==0 or i+1==len(candidates):
                atomic(BASE/'sh-st-pdf-manifest.json',{'schema':'annual-sh-st-pdfs.v1','records':output,'downloaded':len(output),'totalCandidates':len(candidates),'complete':len(output)==len(candidates)})
                print(json.dumps({'stage':'issuer_pdfs','downloaded':len(output),'total':len(candidates)}),flush=True)
    finally:
        atomic(BASE/'sh-st-pdf-manifest.json',{'schema':'annual-sh-st-pdfs.v1','records':output,'downloaded':len(output),'totalCandidates':len(candidates),'complete':len(output)==len(candidates)})

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--job',choices=['index','pdfs','all'],default='all');p.add_argument('--years',nargs='+',type=int,default=[2023,2024,2025]);a=p.parse_args();client=Client()
    if a.job in ('index','all'):index(client,a.years)
    if a.job in ('pdfs','all'):download(client)
