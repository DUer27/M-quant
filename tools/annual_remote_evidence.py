"""有界公开资料采集：保存完整响应，拒绝把今天数据当历史记录。"""
from pathlib import Path
import json,re,sys,time,uuid,argparse
from concurrent.futures import ThreadPoolExecutor,as_completed
from datetime import datetime,timezone
ROOT=Path(__file__).resolve().parents[1];BASE=ROOT/'outputs/long-backtest/pipeline/sources'
def atomic(path,value):
    path.parent.mkdir(parents=True,exist_ok=True);p=path.with_name(path.name+'.'+uuid.uuid4().hex+'.tmp')
    p.write_text(json.dumps(value,ensure_ascii=False,indent=2),encoding='utf-8');p.replace(path)
def fetch_job(job):
    import requests
    name,url,method,kwargs=job
    record={'id':name,'url':url,'retrievedAt':datetime.now(timezone.utc).isoformat()}
    try:
        r=requests.request(method,url,timeout=(5,14),headers={'User-Agent':'Mozilla/5.0','Referer':'https://www.bse.cn/'},**kwargs)
        record.update(status=r.status_code,text=r.text)
        try:record['json']=r.json()
        except Exception:
            t=r.text
            if '[' in t and t.rstrip().endswith(')'):
                try:record['json']=json.loads(t[t.find('['):t.rfind(']')+1])
                except Exception:pass
    except Exception as e:record['error']=str(e)[:300]
    atomic(BASE/(name+'.json'),record)
    summary={k:v for k,v in record.items() if k not in {'text','json'}}
    value=record.get('json')
    if isinstance(value,list) and value and isinstance(value[0],dict):
        summary['topKeys']=list(value[0])
        summary['sample']=value[0].get('content',[])[:2]
    elif isinstance(value,dict):
        summary['keys']=list(value)
        if 'announcements' in value:
            summary['total']=value.get('totalAnnouncement')
            summary['announcements']=[{k:a.get(k) for k in ['secCode','secName','announcementTitle','adjunctUrl','announcementTime']} for a in (value.get('announcements') or [])[:12]]
        elif 'data' in value:summary['data']=value.get('data')
    else:
        text=record.get('text','')
        summary['links']=[(href,re.sub('<[^>]+>','',label)) for href,label in re.findall(r'<a[^>]+href=["\']([^"\']+)["\'][^>]*>(.*?)</a>',text,re.S) if any(k in label for k in ['代码','终止','转板'])][:25]
        summary['preview']=text[:120]
    return summary
def jobs():
    result=[]
    endpoint='https://www.bse.cn/nqxxController/nqxxCnzq.do'
    for code in ['920305','920680','832317','833874','833994']:
        result.append(('bse-lookup-'+code,endpoint,'POST',{'data':{'page':'0','typejb':'T','xxzqdm':code,'sortfield':'xxzqdm','sorttype':'asc'}}))
    result.append(('bse-history-date-probe',endpoint,'POST',{'data':{'page':'0','typejb':'T','xxfcbj[]':'2','xxzqdm':'920000','xxjsrq':'20230103','sortfield':'xxzqdm','sorttype':'asc'}}))
    for name,code in [('yunchuang','920305'),('guangdao','920680')]:
        result.append(('eastmoney-info-'+name,'https://push2.eastmoney.com/api/qt/stock/get','GET',{'params':{'secid':'0.'+code,'fields':'f57,f58,f26,f84,f85,f116'}}))
    for ident,keyword,dates in [('guandian','观典防务 转板','2022-01-01~2022-12-31'),('taixiang','泰祥股份 转板','2022-01-01~2022-12-31'),('hanbo','翰博高新 转板','2022-01-01~2022-12-31'),('yunchuang','云创 终止上市','2025-01-01~2026-12-01'),('guangdao','广道 终止上市','2025-01-01~2026-12-01')]:
        result.append(('cninfo-'+ident,'https://www.cninfo.com.cn/new/hisAnnouncement/query','POST',{'data':{'pageNum':'1','pageSize':'30','tabName':'fulltext','column':'bj','stock':'','searchkey':keyword,'category':'','seDate':dates,'sortName':'time','sortType':'asc','isHLtitle':'true'}}))
    for ident,code in [('yunchuang','835305'),('guangdao','839680')]:
        result.append(('em-ipo-'+ident,'https://datacenter-web.eastmoney.com/api/data/v1/get','GET',{'params':{'reportName':'RPT_NEEQ_ISSUEINFO_LIST','columns':'ALL','filter':'(SECURITY_CODE="'+code+'")','pageSize':'50','pageNumber':'1'}}))
    for ident,code in [('guandian','832317'),('taixiang','833874'),('hanbo','833994'),('yunchuang','835305'),('guangdao','839680')]:
        result.append(('em-ann-'+ident,'https://np-anotice-stock.eastmoney.com/api/security/ann','GET',{'params':{'page_size':'30','page_index':'1','ann_type':'A','client_source':'web','stock_list':code,'begin_time':'2022-01-01','end_time':'2026-12-01'}}))
    for ident,keyword in [('bse-map','北交所 存量上市公司 新旧证券代码 对照表 2025'),('guandian','观典防务 832317 688287 转板 上市 公告'),('yunchuang','云创数据 835305 920305 上市 终止上市'),('guangdao','广道数字 839680 920680 上市 终止上市')]:
        result.append(('search-'+ident,'https://www.bing.com/search','GET',{'params':{'q':keyword,'count':'6'}}))
    result.extend([('bse-market-page','https://www.bse.cn/market_data/stock_data.html','GET',{}),('bse-news-page','https://www.bse.cn/important_news.html','GET',{})])
    return result
if __name__=='__main__':
    with ThreadPoolExecutor(max_workers=4) as pool:
        futures=[pool.submit(fetch_job,j) for j in jobs()]
        results=[]
        for f in as_completed(futures):
            result=f.result();results.append(result);print(json.dumps(result,ensure_ascii=True),flush=True)
    atomic(BASE/'metadata-discovery-summary.json',results)
