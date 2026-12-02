"""按月分页归档沪市正式公告索引；原文可追溯，不能将风险提示当作状态实施。"""
from collections import Counter
from calendar import monthrange
from datetime import datetime,timezone
from hashlib import sha256
import argparse,json
from annual_alternate_sources import BASE,atomic
from annual_sh_st_sources import Client,RAW,init_policy

ENDPOINT='https://query.sse.com.cn/security/stock/queryCompanyBulletinNew.do'
QUERIES={'risk':'风险警示','name':'简称','delisting':'退市整理'}

def unpack(meta,start,end,board,page):
    data=meta.get('data') or {};help=data.get('pageHelp') or {};groups=data.get('result')
    if not isinstance(groups,list) or not isinstance(help.get('total'),int):
        raise ValueError('公告接口缺少分组或分页总数，禁止视为零事件')
    if help.get('pageNo')!=page:raise ValueError('公告返回页码不匹配')
    rows=[]
    for group in groups:
        if not isinstance(group,list):raise ValueError('公告分组结构变化')
        for row in group:
            if not start<=str(row.get('SSEDATE',''))[:10]<=end:raise ValueError('公告日期超出查询范围')
            code=str(row.get('SECURITY_CODE',''))
            if len(code)!=6 or not code.isdigit():raise ValueError('证券代码异常')
            if board=='2' and not code.startswith('688'):raise ValueError('科创板查询混入其他板块')
            rows.append(row)
    return help,groups,rows

def collect(client,years,queries):
    manifest_path=BASE/'sh-st-announcement-index.json'
    manifest=json.loads(manifest_path.read_text(encoding='utf-8')) if manifest_path.exists() else {'schema':'annual-sh-announcement-index.v1','batches':{},'scope':{'start':'2023-01-01','end':'2025-12-31','boards':['main','star']},'complete':False}
    for year in years:
        for month in range(1,13):
            start=f'{year}-{month:02d}-01';end=f'{year}-{month:02d}-{monthrange(year,month)[1]}'
            for query in queries:
                for board in ('1','2'):
                    key=f'{year}-{month:02d}-{query}-board{board}';page=1;all_groups=[];flat=[];receipts=[];expected=None
                    while True:
                        params={'isPagination':'true','pageHelp.pageSize':'100','pageHelp.pageNo':str(page),'pageHelp.cacheSize':'1','pageHelp.beginPage':str(page),'pageHelp.endPage':str(page),'START_DATE':start,'END_DATE':end,'SECURITY_CODE':'','TITLE':QUERIES[query],'BULLETIN_TYPE':'','stockType':board}
                        name=f'ann-index/{key}-p{page:03d}';meta=client.fetch(name,ENDPOINT,params)
                        if meta.get('parameters')!=params:raise ValueError('缓存参数与查询不匹配')
                        help,groups,rows=unpack(meta,start,end,board,page)
                        if expected is None:expected=help['total']
                        elif expected!=help['total']:raise ValueError('采集期间分页总数变化，需重新核对')
                        all_groups.extend(groups);flat.extend(rows);receipts.append({'file':str((RAW/(name+'.json')).relative_to(BASE)).replace('\\','/'),'sha256':sha256(meta.get('text','').encode('utf-8')).hexdigest(),'retrievedAt':meta.get('retrievedAt'),'groups':len(groups),'page':page})
                        if page>=help.get('pageCount',0):break
                        if not groups:raise ValueError('中间页为空，禁止标记完整')
                        page+=1
                    if len(all_groups)!=expected:raise ValueError('公告分组总数验收失败：'+key)
                    unique={str(r.get('ORG_BULLETIN_ID'))+'|'+r['URL']:r for r in flat}
                    manifest['batches'][key]={'start':start,'end':end,'query':query,'keyword':QUERIES[query],'board':board,'groups':len(all_groups),'reportedGroups':expected,'rows':len(flat),'records':list(unique.values()),'receipts':receipts,'complete':True}
                    manifest['updatedAt']=datetime.now(timezone.utc).isoformat()
                    required={f'{y}-{m:02d}-{q}-board{b}' for y in (2023,2024,2025) for m in range(1,13) for q in QUERIES for b in ('1','2')}
                    manifest['complete']=required.issubset(manifest['batches'])
                    manifest['completedBatches']=len(required.intersection(manifest['batches']));manifest['requiredBatches']=len(required)
                    atomic(manifest_path,manifest)
                    atomic(BASE/'sh-st-progress.json',{'stage':'announcement_index','completedBatches':manifest['completedBatches'],'requiredBatches':len(required),'lastBatch':key,'lastRows':len(flat),'indexComplete':manifest['complete'],'canRunBacktest':False,'updatedAt':manifest['updatedAt']})
                    print(json.dumps({'batch':key,'groups':expected,'files':len(flat),'completedBatches':manifest['completedBatches'],'requiredBatches':len(required)},ensure_ascii=True),flush=True)
    return manifest

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--years',nargs='+',type=int,default=[2023,2024,2025]);p.add_argument('--queries',nargs='+',choices=list(QUERIES),default=list(QUERIES));a=p.parse_args()
    init_policy();collect(Client(),a.years,a.queries)
