"""沪市历史ST补采来源：官方年鉴、正式公告；限速、缓存、保留原文。"""
from pathlib import Path
from datetime import datetime,timezone
from urllib.parse import urljoin,urlparse
from hashlib import sha256
import argparse,json,re,time,requests
from annual_alternate_sources import ROOT,BASE,atomic
RAW=BASE/'raw/sh-st';SOURCES=BASE/'sources'

class Client:
    def __init__(self):self.session=requests.Session();self.last=0;self.failures=0;self.disabled=False
    def fetch(self,name,url,params=None,method='GET',binary=False):
        path=RAW/(name+('.pdf' if binary else '.json'));receipt=path.with_suffix('.receipt.json')
        if path.exists() and (not binary or receipt.exists()):return json.loads(receipt.read_text(encoding='utf-8')) if binary else json.loads(path.read_text(encoding='utf-8'))
        access=BASE/'sh-st-access-policy.json'
        policies=json.loads(access.read_text(encoding='utf-8')) if access.exists() else {'disabledHosts':{}}
        host=urlparse(url).netloc
        if host in policies['disabledHosts']:raise RuntimeError('来源主机已停用，禁止重试：'+host)
        if self.disabled:raise RuntimeError('当前来源拒绝访问或连续失败，已停止本轮请求')
        time.sleep(max(0,1.2-(time.monotonic()-self.last)));self.last=time.monotonic();meta={'source':url,'parameters':params,'method':method,'retrievedAt':datetime.now(timezone.utc).isoformat()}
        try:
            referer='https://www.cninfo.com.cn/' if host.endswith('cninfo.com.cn') else 'https://www.sse.com.cn/'
            r=self.session.request(method,url,params=params if method=='GET' else None,data=params if method=='POST' else None,headers={'User-Agent':'Mozilla/5.0','Referer':referer},timeout=(7,30));meta['httpStatus']=r.status_code
            if r.status_code in (401,403,429) or 'denied' in r.headers.get('X-Tengine-Error','').lower():
                self.disabled=True;policies['disabledHosts'][host]={'reason':r.headers.get('X-Tengine-Error') or 'HTTP '+str(r.status_code),'retryAllowed':False,'detectedAt':meta['retrievedAt']};atomic(access,policies)
                atomic(RAW/(name+'.blocked-response.json'),{**meta,'responseHeaders':dict(r.headers),'bodyPreview':r.text[:500]})
                raise RuntimeError('来源拒绝自动访问，已停止该主机请求')
            r.raise_for_status()
            if binary:
                if not r.content.startswith(b'%PDF-'):raise ValueError('公开PDF地址未返回PDF，未作为年鉴采用')
                path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(r.content);meta.update(sha256=sha256(r.content).hexdigest(),bytes=len(r.content));atomic(receipt,meta)
            else:
                r.encoding='utf-8';meta['text']=r.text
                try:meta['data']=r.json()
                except ValueError:
                    if r.text.strip().startswith(('jsonpCallback(','jQuery','null(')):
                        a=r.text.find('(');meta['data']=json.loads(r.text[a+1:r.text.rfind(')')])
                atomic(path,meta)
            self.failures=0;return meta
        except Exception as error:
            self.failures+=1
            if self.failures>=3:self.disabled=True
            atomic(RAW/(name+'.error.json'),{**meta,'error':str(error),'sourceDisabled':self.disabled});raise

def init_policy():
    atomic(BASE/'sh-st-policy.json',{'schema':'annual-sh-st-policy.v1','scope':{'exchange':'sh','boards':['main','star'],'start':'2023-01-01','end':'2025-12-31','baseDate':'2022-12-30'},'baseline':'官方历史年末名称/状态加完整变更事件核验；不以当前名单回灌','states':['normal_verified','risk_warning_verified','unknown'],'missingDefault':None,'allowStateInterpolation':False,'sourcePriority':['sse_official_history','issuer_formal_announcement','cross_source_check'],'fields':['canonicalCode','sourceCode','riskType','announcedAt','effectiveDate','withdrawalEffectiveDate','source','sourceSha256','verificationState'],'includeDelisted':True,'eventTypesSeparated':['actual_implementation','actual_withdrawal','possible_future_risk','trading_phase_change'],'stage':'source_collection'})

def probe(client):
    url='https://query.sse.com.cn/security/stock/queryCompanyBulletinNew.do'
    params={'isPagination':'true','pageHelp.pageSize':'5','pageHelp.pageNo':'1','pageHelp.beginPage':'1','pageHelp.endPage':'1','pageHelp.cacheSize':'1','START_DATE':'2022-01-01','END_DATE':'2022-12-31','SECURITY_CODE':'','TITLE':'风险警示','BULLETIN_TYPE':''}
    value=client.fetch('sse-st-announcement-probe',url,params,'POST');data=value.get('data') or {};print(json.dumps({'source':'sse-announcements','keys':list(data),'pageHelp':{k:v for k,v in (data.get('pageHelp') or {}).items() if k!='data'},'result':data.get('result'),'preview':value.get('text','')[:200] if not data else None},ensure_ascii=True)[:10000],flush=True)
    url='https://www.sse.com.cn/xhtml/home/2021public/querySearch/search_listedCompanyInfo_2021.js';value=client.fetch('sse-riskplate-adapter',url)
    text=value.get('text','');patterns=['riskplate','STOCK_ABBR','RISK','riskWarning','风险警示']
    print(json.dumps({'source':'sse-riskplate-adapter','matches':{p:[text[max(0,m.start()-220):m.start()+650] for m in list(re.finditer(p,text))[:4]] for p in patterns}},ensure_ascii=True),flush=True)

def books(client):
    page=json.loads((SOURCES/'sse-yearly-index.json').read_text(encoding='utf-8'))['text'];links=re.findall(r'<a[^>]+href=[\"\x27]([^\"\x27]+)[\"\x27][^>]*>(.*?)</a>',page,re.S)
    for year in (2023,2024,2025):
        matches=[u for u,label in links if str(year)+'卷' in re.sub('<[^>]+>','',label) and u.lower().endswith('.pdf')]
        if len(matches)!=1:raise ValueError('官方年鉴链接不唯一：'+str(year))
        value=client.fetch('sse-yearbook-'+str(year),urljoin('https://www.sse.com.cn',matches[0]),binary=True);print(json.dumps({'source':'sse-yearbook','volumeYear':year,**value},ensure_ascii=True),flush=True)

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--job',choices=['probe','books','all'],default='all');a=p.parse_args();init_policy();client=Client()
    if a.job in ('probe','all'):probe(client)
    if a.job in ('books','all'):books(client)
