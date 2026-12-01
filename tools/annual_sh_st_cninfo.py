"""巨潮公开披露源：补充公告索引与发行人PDF，不绕过被拒绝的来源。"""
from calendar import monthrange
from datetime import datetime,timezone
from hashlib import sha256
import argparse,json,re
from annual_alternate_sources import BASE,atomic
from annual_sh_st_sources import Client,RAW
from annual_sh_st_announcements import QUERIES
URL='https://www.cninfo.com.cn/new/hisAnnouncement/query'

def normalized_title(value):return re.sub(r'[\s：:，,。\.、（）()《》“”"\-]','',re.sub('<[^>]+>','',value))

def index(client,years):
    path=BASE/'sh-st-cninfo-index.json'
    out=json.loads(path.read_text(encoding='utf-8')) if path.exists() else {'schema':'annual-sh-cninfo-index.v1','batches':{},'complete':False}
    for year in years:
        for month in range(1,13):
            start=f'{year}-{month:02d}-01';end=f'{year}-{month:02d}-{monthrange(year,month)[1]}'
            for query,keyword in QUERIES.items():
                key=f'{year}-{month:02d}-{query}';page=1;rows=[];total=None;pages=[]
                while True:
                    params={'pageNum':str(page),'pageSize':'30','column':'sse','tabName':'fulltext','plate':'sh','stock':'','searchkey':keyword,'secid':'','category':'','trade':'','seDate':start+'~'+end,'sortName':'time','sortType':'desc','isHLtitle':'false'}
                    name=f'cninfo-index/{key}-p{page:03d}';meta=client.fetch(name,URL,params,'POST');data=meta.get('data') or {};items=data.get('announcements') or []
                    if meta.get('parameters')!=params:raise ValueError('巨潮缓存参数不匹配')
                    if not isinstance(data.get('totalAnnouncement'),int):raise ValueError('巨潮返回缺少总数')
                    if total is None:total=data['totalAnnouncement']
                    elif data['totalAnnouncement']!=total:raise ValueError('巨潮查询分页总数变化')
                    for item in items:
                        code=item['secCode'];date=str(item.get('adjunctUrl','')).split('/')[1]
                        if not code.startswith('6') or not start<=date<=end:raise ValueError('巨潮查询日期或沪市板块筛选未生效')
                        if keyword not in normalized_title(item['announcementTitle']):raise ValueError('巨潮关键词筛选未生效')
                    rows.extend(items);pages.append({'file':str((RAW/(name+'.json')).relative_to(BASE)).replace('\\','/'),'sha256':sha256(meta.get('text','').encode('utf-8')).hexdigest(),'rows':len(items)})
                    if not data.get('hasMore'):break
                    if not items:raise ValueError('巨潮中间页为空')
                    page+=1
                if len(rows)!=total:raise ValueError('巨潮分页条数验收不一致：'+key)
                unique={r['announcementId']:r for r in rows}
                if len(unique)!=total:raise ValueError('巨潮跨页公告重复，不能认为完整')
                out['batches'][key]={'start':start,'end':end,'keyword':keyword,'total':total,'records':rows,'pages':pages,'complete':True}
                required={f'{y}-{m:02d}-{q}' for y in (2023,2024,2025) for m in range(1,13) for q in QUERIES}
                out.update(complete=required.issubset(out['batches']),completedBatches=len(required.intersection(out['batches'])),requiredBatches=len(required),updatedAt=datetime.now(timezone.utc).isoformat())
                atomic(path,out)
                print(json.dumps({'source':'cninfo','batch':key,'rows':total,'completedBatches':out['completedBatches'],'requiredBatches':len(required)}),flush=True)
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
