"""取得适用于目标期的新股及价格限制原公告，保存完整PDF和元数据。"""
import json
from datetime import datetime,timezone
from annual_completion_sources import Sources,WORK
from prepare_long_backtest import atomic,read


def collect():
    source=Sources()
    jobs=[('main-registration','中重科技','sh','2023-04-01~2023-04-10','603135'),
          ('chinext','金三江','sz','2021-09-01~2021-09-14','301059'),
          ('main-before-registration','金海通','sh','2023-03-01~2023-03-07','603061'),
          ('bse-ipo','中诚咨询','bj','2025-10-28~2025-11-07','920003'),
          ('star','中芯集成','sh','2023-05-01~2023-05-10','688469')]
    results=[]
    for name,keyword,market,span,code in jobs:
        params={'pageNum':'1','pageSize':'30','column':{'sh':'sse','sz':'szse','bj':'bj'}[market],
            'plate':market,'tabName':'fulltext','stock':'','searchkey':keyword,'category':'','seDate':span,
            'sortName':'time','sortType':'asc','isHLtitle':'false'}
        value=source.fetch('rule-notices/'+name+'-index','https://www.cninfo.com.cn/new/hisAnnouncement/query',params,
            'https://www.cninfo.com.cn/',method='POST',form=True)
        data=value.get('data') or {}
        rows=[r for r in (data.get('announcements') or []) if r['secCode'] in (code,'920680') and
            any(s in r['announcementTitle'] for s in ('上市公告','上市交易风险','上市首日','上市特别风险'))]
        rows.sort(key=lambda r:(len(r['announcementTitle']),r['announcementId']))
        if not rows:
            print(json.dumps({'id':name,'candidates':[(r['secCode'],r['announcementTitle']) for r in (data.get('announcements') or [])]},ensure_ascii=True))
            continue
        row=rows[0]
        pdf=source.fetch('rule-notices/'+name,'https://static.cninfo.com.cn/'+row['adjunctUrl'],binary=True)
        results.append({'id':name,'announcement':row,'pdf':pdf})
        atomic(WORK/'rule-notice-manifest.json',{'retrievedAt':datetime.now(timezone.utc).isoformat(),'records':results})
        print(json.dumps({'id':name,'title':row['announcementTitle'],'file':pdf['binaryFile']},ensure_ascii=True),flush=True)
    atomic(WORK/'rule-notice-manifest.json',{'retrievedAt':datetime.now(timezone.utc).isoformat(),'records':results})


if __name__=='__main__':
    collect()
