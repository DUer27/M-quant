"""目标期特殊交易规则及预热停牌的有界官方来源检索。"""
import json
import re
from annual_completion_sources import Sources,WORK
from annual_completion_issuer_pdfs import pdf_text
from prepare_long_backtest import read,atomic


def collect():
    source=Sources()
    mapping=read(WORK/'sources/cninfo-all-a-stock.json')['data']['stockList']
    orgs={r['code']:r['orgId'] for r in mapping}
    jobs=[('warmup-000004-stock','000004','sz','2022-04-25~2022-05-06','000004,'+orgs['000004']),
          ('warmup-000510','000510','sz','2022-09-01~2022-09-21',''),
          ('bse-ipo-stock','832982','bj','2023-07-10~2023-07-21','832982,'+orgs['832982'])]
    results=[]
    for name,code,market,span,stock in jobs:
        params={'pageNum':'1','pageSize':'30','column':{'sh':'sse','sz':'szse','bj':'bj'}[market],
            'plate':market,'tabName':'fulltext','stock':stock,'searchkey':'' if stock else code,'category':'','seDate':span,
            'sortName':'time','sortType':'asc','isHLtitle':'false'}
        raw=source.fetch('special-notices/'+name+'-index','https://www.cninfo.com.cn/new/hisAnnouncement/query',
            params,method='POST',form=True)
        data=raw.get('data') or {}
        all_rows=list(data.get('announcements') or [])
        page=1
        total=data.get('totalAnnouncement')
        while data.get('hasMore'):
            page+=1
            extra=source.fetch('special-notices/'+name+'-index-p'+str(page),
                'https://www.cninfo.com.cn/new/hisAnnouncement/query',{**params,'pageNum':str(page)},method='POST',form=True)
            data=extra.get('data') or {}
            if data.get('totalAnnouncement')!=total or not data.get('announcements'):
                raise ValueError('特殊公告分页计数或内容异常')
            all_rows.extend(data['announcements'])
        if len(all_rows)!=total:
            raise ValueError('特殊公告索引不完整')
        records=[]
        for row in all_rows:
            title=re.sub('<[^>]+>','',row['announcementTitle'])
            if row['secCode']!=code or not any(t in title for t in ('停牌','复牌','风险警示','上市公告','上市交易风险','上市首日')):
                continue
            print(json.dumps({'id':name,'code':row['secCode'],'title':title},ensure_ascii=True),flush=True)
            pdf=source.fetch('special-notices/'+row['announcementId'],
                'https://static.cninfo.com.cn/'+row['adjunctUrl'],binary=True)
            text,path=pdf_text(WORK/pdf['binaryFile'])
            records.append({'announcement':row,'pdf':pdf,'textFile':str(path.relative_to(WORK)).replace('\\','/')})
        results.append({'id':name,'indexSha256':raw['sha256'],'records':records,'total':data.get('totalAnnouncement')})
        atomic(WORK/'special-notice-manifest.json',{'records':results})


if __name__=='__main__':
    collect()
