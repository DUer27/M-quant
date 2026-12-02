from pathlib import Path
from datetime import datetime,timezone
from html.parser import HTMLParser
from urllib.parse import urljoin
import json,re,time,requests
ROOT=Path(__file__).resolve().parents[1];BASE=ROOT/'outputs/long-backtest/pipeline/sources'
class Page(HTMLParser):
    def __init__(self):super().__init__();self.parts=[];self.links=[];self.skip=0
    def handle_starttag(self,tag,attrs):
        if tag in ('script','style'):self.skip+=1
        data=dict(attrs)
        if tag=='a' and data.get('href'):self.links.append(data['href'])
    def handle_endtag(self,tag):
        if tag in ('script','style') and self.skip:self.skip-=1
        if tag in ('p','div','tr','li','h1','h2'):self.parts.append('\n')
    def handle_data(self,data):
        if not self.skip:self.parts.append(data)

def save(name,url,params=None):
    result={'source':url,'parameters':params,'retrievedAt':datetime.now(timezone.utc).isoformat()}
    try:
        response=requests.get(url,params=params,headers={'User-Agent':'Mozilla/5.0','Referer':'https://www.bse.cn/'},timeout=(6,18));result['status']=response.status_code;response.raise_for_status();response.encoding='utf-8'
        result['html']=response.text;page=Page();page.feed(response.text);text=re.sub(r'[ \t\r\f\v]+',' ',''.join(page.parts));result['text']=text;result['links']=[urljoin(response.url,href) for href in page.links]
        summary={'name':name,'status':response.status_code,'length':len(text),'matches':[text[max(0,m.start()-100):m.start()+450] for m in list(re.finditer('切换|试点|2025年|2025 年',text))[:12]],'relevantLinks':[href for href in result['links'] if 'important_news' in href or '.pdf' in href.lower()][:20]}
    except Exception as error:result['error']=str(error)[:250];summary={'name':name,'error':result['error']}
    BASE.mkdir(parents=True,exist_ok=True);(BASE/(name+'.json')).write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf-8');print(json.dumps(summary,ensure_ascii=True),flush=True);time.sleep(1.2)
if __name__=='__main__':
    jobs=[('bse-symbol-pilot-notice','https://www.bse.cn/important_news/200025603.html'),('bse-symbol-pilot-list','https://www.bse.cn/important_news/200025487.html'),('bse-symbol-full-notice','https://www.bse.cn/important_news/200026735.html')]
    for name,url in jobs:save(name,url)
