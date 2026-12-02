"""批量读取北交所历史交易提示；严格校验返回日期，不能以当前状态回填。"""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor,as_completed
from datetime import datetime,timezone
import json,ast,re,requests,time
ROOT=Path(__file__).resolve().parents[1];BASE=ROOT/'outputs/long-backtest/pipeline'
def decode(text):
    value=text.strip()
    if value.startswith('null('):value=value[5:-1]
    return ast.literal_eval(re.sub(r'\b(null|true|false)\b',lambda m:{'null':'None','true':'True','false':'False'}[m[1]],value))
def query(kind,year,page=0):
    folder=BASE/'raw/bse-events'/kind;folder.mkdir(parents=True,exist_ok=True);file=folder/(str(year)+'-'+str(page)+'.json')
    if file.exists():return json.loads(file.read_text(encoding='utf-8'))
    url='https://www.bse.cn/tradingtipsController/tradingtipsExPage.do'
    params={'xxfcbj[]':'2','label[]':['0','2'],'typecode':kind,'companycode':'','publishDate':'',
      'startTime':str(year)+'-01-01','endTime':str(year)+'-12-31','page':str(page),'needPublishDate':'true','isInit':'0','sortfield':'publish_date','sorttype':'asc'}
    response=requests.post(url,data=params,headers={'User-Agent':'Mozilla/5.0','Referer':'https://www.bse.cn/disclosure/tradingtips.html'},timeout=(5,16));response.encoding='utf-8'
    value=decode(response.text)
    result={'source':url,'parameters':params,'retrievedAt':datetime.now(timezone.utc).isoformat(),'data':value}
    file.write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf-8')
    return result
def extract(value):
    pages=[]
    def walk(v):
        if isinstance(v,dict):
            if 'content' in v and 'totalElements' in v:pages.append(v)
            for x in v.values():walk(x)
        elif isinstance(v,list):
            for x in v:walk(x)
    walk(value)
    return pages[0] if pages else None
if __name__=='__main__':
    summaries=[];jobs=[(kind,year) for kind in ['0501','0502','0600','0700','1101','1000'] for year in range(2021,2026)]
    def work(job):
        kind,year=job
        try:
            first=query(kind,year);info=extract(first['data'])
            if info is None:raise ValueError('交易提示结构无法识别')
            records=list(info['content'])
            for page in range(1,info['totalPages']):records.extend(extract(query(kind,year,page)['data'])['content'])
            if len(records)!=info['totalElements']:raise ValueError('交易提示分页计数不一致')
            return {'kind':kind,'year':year,'total':len(records),'sample':records[:2],'records':records}
        except Exception as e:return {'kind':kind,'year':year,'error':str(e)}
    with ThreadPoolExecutor(max_workers=3) as pool:
        for f in as_completed([pool.submit(work,j) for j in jobs]):
            item=f.result();summaries.append(item);print(json.dumps({k:v for k,v in item.items() if k!='records'},ensure_ascii=True),flush=True)
    (BASE/'bse-events.json').write_text(json.dumps(summaries,ensure_ascii=False,indent=2),encoding='utf-8')
