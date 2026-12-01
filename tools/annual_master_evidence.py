"""北交所公开公告结构化查询，保留原始回包及筛选结果。"""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor,as_completed
import requests,json,re
ROOT=Path(__file__).resolve().parents[1];BASE=ROOT/'outputs/long-backtest/pipeline/sources'
FIELDS=['companyCd','xxfcbj','companyName','disclosureTitle','disclosurePostTitle','destFilePath','publishDate','fileExt']
def query(job):
    name,endpoint,code,keyword,start,end=job
    url='https://www.bse.cn/disclosureInfoController/'+endpoint
    data={'page':'0','companyCd':code,'keyword':keyword,'startTime':start,'endTime':end,
          'xxfcbj[]':'2','siteId':'6','isNewThree':'1','needFields[]':FIELDS}
    if endpoint=='stockInfoResult.do':data['disclosureType']='9506'
    record={'url':url,'parameters':data}
    try:
        r=requests.post(url,data=data,headers={'User-Agent':'Mozilla/5.0','Referer':'https://www.bse.cn/disclosure/announcement.html'},timeout=(5,16))
        r.encoding='utf-8';record.update(status=r.status_code,text=r.text)
        text=r.text.strip()
        if text.startswith('['):value=json.loads(text)
        else:value=json.loads(text[text.find('['):text.rfind(']')+1])
        record['data']=value
        def rows(v):
            if isinstance(v,dict):
                if any(k in v for k in ['disclosureTitle','destFilePath']):yield v
                for x in v.values():yield from rows(x)
            elif isinstance(v,list):
                for x in v:yield from rows(x)
        found=list(rows(value))
        summary={'id':name,'status':r.status_code,'rows':found[:12]}
    except Exception as e:record['error']=str(e)[:220];summary={'id':name,'error':record['error'],'preview':record.get('text','')[:100]}
    (BASE/(name+'.json')).write_text(json.dumps(record,ensure_ascii=False,indent=2),encoding='utf-8')
    return summary
if __name__=='__main__':
    jobs=[]
    for ident,code in [('guandian','832317'),('taixiang','833874'),('hanbo','833994')]:
        for kind,endpoint in [('company','companyAnnouncement.do'),('exchange','stockInfoResult.do')]:
            jobs.append(('bse-transfer-'+ident+'-'+kind,endpoint,code,'终止上市','2022-01-01','2022-12-31'))
    for ident,code in [('yunchuang','920305'),('guangdao','920680')]:
        jobs.append(('bse-retired-'+ident,'companyAnnouncement.do',code,'终止上市','2025-01-01','2026-12-01'))
    jobs.append(('bse-code-switch-news','stockInfoResult.do','','证券代码','2025-01-01','2025-12-31'))
    with ThreadPoolExecutor(max_workers=3) as pool:
        for f in as_completed([pool.submit(query,j) for j in jobs]):print(json.dumps(f.result(),ensure_ascii=True),flush=True)
