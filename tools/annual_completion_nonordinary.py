"""核对已采复权事件与普通分红清单差集，保留非普通权益的发行人原公告。"""
import collections
import json
from datetime import date,timedelta

from annual_completion_sources import Sources,BASE,WORK
from annual_completion_issuer_pdfs import pdf_text
from prepare_long_backtest import read,atomic


def collect():
    actions=read(WORK/'corporate-actions.json')
    known={(code,row['dividOperateDate']) for code,rows in actions['actions'].items() for row in rows}
    missing=[]
    for path in (WORK/'adjustments').glob('*.json'):
        value=read(path)
        for row in value['rows']:
            day=row['dividOperateDate']
            if '2023-01-01'<=day<='2025-12-31' and (value['code'],day) not in known:
                missing.append((value['code'],day))
    orgs={r['code']:r['orgId'] for r in read(WORK/'sources/cninfo-all-a-stock.json')['data']['stockList']}
    source=Sources()
    results=[]
    for code,day in sorted(missing):
        if code not in orgs:
            raise ValueError(code+'非普通权益需要有效发行人检索身份')
        params={'pageNum':'1','pageSize':'30','column':'sse' if code.startswith('6') else 'szse','plate':'sh' if code.startswith('6') else 'sz',
            'tabName':'fulltext','stock':code+','+orgs[code],'searchkey':'配股','category':'',
            'seDate':(date.fromisoformat(day)-timedelta(days=35)).isoformat()+'~'+(date.fromisoformat(day)+timedelta(days=3)).isoformat(),
            'sortName':'time','sortType':'asc','isHLtitle':'false'}
        raw=source.fetch('nonordinary/'+code+'-'+day+'-index','https://www.cninfo.com.cn/new/hisAnnouncement/query',params,method='POST',form=True)
        data=raw.get('data') or {}
        if data.get('hasMore'):
            raise ValueError(code+'非普通事件索引需要分页，不能截断后认定完整')
        candidates=[]
        for row in data.get('announcements') or []:
            if row['secCode']!=code or not any(k in row['announcementTitle'] for k in ('配股结果','配股发行结果','股份变动','恢复交易','复牌')):
                continue
            pdf=source.fetch('nonordinary/'+row['announcementId'],'https://static.cninfo.com.cn/'+row['adjunctUrl'],binary=True)
            text,path=pdf_text(WORK/pdf['binaryFile'])
            candidates.append({'announcement':row,'pdf':pdf,'textFile':str(path.relative_to(WORK)).replace('\\','/')})
        result={'code':code,'adjustmentDate':day,'indexSourceSha256':raw['sha256'],'sourceRecords':candidates,
            'classification':'issuer_rights_issue' if candidates else 'requires_issuer_review','executionPolicy':'block_if_held_until_supported'}
        results.append(result)
        atomic(WORK/'nonordinary-action-evidence.json',{'schema':'annual-nonordinary-action-evidence.v1','records':results,'complete':False})
        print(json.dumps({'code':code,'date':day,'candidateDocuments':len(candidates)},ensure_ascii=True),flush=True)
    total=len(list((WORK/'adjustments').glob('*.json')))
    report={'schema':'annual-nonordinary-action-evidence.v1','records':results,'complete':total==5596,
        'adjustmentStocksChecked':total,'unmatchedEvents':len(missing),'executionPolicy':'block_if_held_until_supported','canRunBacktest':False}
    atomic(WORK/'nonordinary-action-evidence.json',report)


if __name__=='__main__':
    collect()
