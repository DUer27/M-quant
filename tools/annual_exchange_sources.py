"""交易所与东财替代源：保留原文，小并发限速，返回值逐项校验。"""
from pathlib import Path
from datetime import datetime,timezone
from io import BytesIO
import argparse,json,time,re,hashlib
import requests
from annual_alternate_sources import BASE,atomic

def fetch(name,url,params,referer):
    target=BASE/'sources'/(name+'.json')
    if target.exists():
        old=json.loads(target.read_text(encoding='utf-8'))
        if old.get('parameters')==params and old.get('data') is not None:return old
    value={'source':url,'parameters':params,'retrievedAt':datetime.now(timezone.utc).isoformat()}
    try:
        time.sleep(1.2)
        response=requests.get(url,params=params,headers={'User-Agent':'Mozilla/5.0','Referer':referer},timeout=(6,22));value.update(httpStatus=response.status_code,text=response.text)
        response.raise_for_status()
        try:value['data']=response.json()
        except ValueError:value['error']='返回不是JSON'
    except requests.RequestException as error:value['error']=str(error)[:300]
    atomic(target,value)
    return value

def probe():
    for year in (2023,):
        params={'sqlId':'GW_PL_JYTS_TFPXX','isPagination':'true','pageHelp.pageSize':'100','pageHelp.pageNo':'1','productCode':'','keyWords':'','startStopDate':str(year)+'0101','endStopDate':str(year)+'1231'}
        out=fetch('sse-suspension-'+str(year)+'-probe','https://query.sse.com.cn/commonSoaQuery.do',params,'https://www.sse.com.cn/disclosure/dealinstruc/suspension/stock/')
        data=out.get('data') or {};print(json.dumps({'id':'sse-suspension','error':out.get('error'),'preview':out.get('text','')[:160] if not data else None,'pageHelp':{k:v for k,v in (data.get('pageHelp') or {}).items() if k!='data'},'sample':(data.get('result') or [])[:5]},ensure_ascii=True),flush=True)
    endpoint='https://datacenter-web.eastmoney.com/api/data/v1/get'
    for day in ('2023-06-13','2025-05-06'):
        params={'reportName':'RPT_CUSTOM_SUSPEND_DATA_INTERFACE','columns':'ALL','pageSize':'5','pageNumber':'1','sortColumns':'SUSPEND_START_DATE','sortTypes':'-1','source':'WEB','client':'WEB','filter':"(DATETIME='"+day+"')"}
        out=fetch('em-suspension-exact-'+day,endpoint,params,'https://data.eastmoney.com/tfpxx/');data=out.get('data') or {};result=data.get('result') or {}
        print(json.dumps({'id':day,'error':out.get('error'),'message':data.get('message'),'count':result.get('count'),'sample':result.get('data')},ensure_ascii=True),flush=True)
    import akshare as ak,inspect
    source=inspect.getsource(ak.stock_info_sz_name_code)
    atomic(BASE/'sources/szse-list-adapter.json',{'source':'installed.akshare.stock_info_sz_name_code','text':source})
    print(json.dumps({'szseListAdapter':source},ensure_ascii=True),flush=True)

def sse_suspensions():
    rows=[]; receipts=[]
    for year in range(2021,2026):
        common={'sqlId':'GW_PL_JYTS_TFPXX','isPagination':'true','pageHelp.pageSize':'100','productCode':'','keyWords':'','startStopDate':str(year)+'0101','endStopDate':str(year)+'1231'}
        first=fetch('sse-suspension-'+str(year)+'-1','https://query.sse.com.cn/commonSoaQuery.do',{**common,'pageHelp.pageNo':'1'},'https://www.sse.com.cn/disclosure/dealinstruc/suspension/stock/')
        value=first.get('data') or {}; page=value.get('pageHelp') or {}
        if first.get('error') or not isinstance(value.get('result'),list) or 'pageCount' not in page:raise ValueError('上交所停牌返回结构无效：'+str(year))
        total=page['total']; all_rows=list(value['result'])
        for number in range(2,page['pageCount']+1):
            response=fetch('sse-suspension-'+str(year)+'-'+str(number),'https://query.sse.com.cn/commonSoaQuery.do',{**common,'pageHelp.pageNo':str(number)},'https://www.sse.com.cn/disclosure/dealinstruc/suspension/stock/')
            data=response.get('data') or {}
            if response.get('error') or (data.get('pageHelp') or {}).get('total')!=total:raise ValueError('上交所分页总数变化，停止发布')
            all_rows.extend(data.get('result') or [])
        if len(all_rows)!=total:raise ValueError('上交所分页记录数不符')
        if any(not re.fullmatch(r'\d{8}',str(r.get('startStopDate',''))) or r['startStopDate']>str(year)+'1231' or (r.get('endStopDate') and r['endStopDate']<str(year)+'0101') for r in all_rows):raise ValueError('上交所记录与请求年度无交集，拒绝使用')
        rows.extend(all_rows);receipts.append({'year':year,'rows':total,'pages':page['pageCount']})
        print(json.dumps({'source':'sse.suspensions','year':year,'rows':total,'pages':page['pageCount']},ensure_ascii=True),flush=True)
    unique={json.dumps(row,ensure_ascii=True,sort_keys=True):row for row in rows}
    atomic(BASE/'sse-suspensions.json',{'schema':'annual-sse-suspensions.v1','source':'https://query.sse.com.cn/commonSoaQuery.do','sqlId':'GW_PL_JYTS_TFPXX','range':{'start':'2021-01-01','end':'2025-12-31'},'completePagination':True,'rows':list(unique.values()),'receipts':receipts,'note':'完整分页不等于所有目标证券逐日状态已完整；还须排除转债/转股、核对停牌终止日语义与跨起点停牌。'})

def szse_listing():
    import pandas as pd
    url='https://www.szse.cn/api/report/ShowReport';params={'SHOWTYPE':'xlsx','CATALOGID':'1110','TABKEY':'tab1'}
    time.sleep(1.2);r=requests.get(url,params=params,headers={'User-Agent':'Mozilla/5.0','Referer':'https://www.szse.cn/market/product/stock/list/index.html'},timeout=(6,22));r.raise_for_status()
    frame=pd.read_excel(BytesIO(r.content),dtype=str).fillna('');rows=frame.to_dict('records')
    if not {'A股代码','A股简称','A股上市日期'}.issubset(frame.columns):raise ValueError('深交所主表字段缺失')
    value={'source':url,'parameters':params,'retrievedAt':datetime.now(timezone.utc).isoformat(),'asOfDate':datetime.now().date().isoformat(),'columns':list(frame.columns),'rows':rows,'sha256':hashlib.sha256(r.content).hexdigest()}
    atomic(BASE/'sources/szse-current-official-list.json',value)
    print(json.dumps({'source':'szse.current_list','rows':len(rows),'columns':list(frame.columns)},ensure_ascii=True),flush=True)

def remaining_probes():
    endpoint='https://datacenter-web.eastmoney.com/api/data/v1/get'
    for day in ('2023-06-13','2025-05-06'):
        params={'reportName':'RPT_CUSTOM_SUSPEND_DATA_INTERFACE','columns':'ALL','pageSize':'3','pageNumber':'1','sortColumns':'SUSPEND_START_DATE','sortTypes':'-1','source':'WEB','client':'WEB','filter':"(MARKET=\"全部\")(DATETIME='"+day+"')"}
        value=fetch('em-suspension-verified-date-'+day,endpoint,params,'https://data.eastmoney.com/tfpxx/');data=value.get('data') or {};info=data.get('result') or {}
        print(json.dumps({'id':day,'message':data.get('message'),'count':info.get('count'),'sample':info.get('data')},ensure_ascii=True),flush=True)
    for name,url in [('sse-sitemap','https://www.sse.com.cn/home/map/'),('sina-name-sample','https://vip.stock.finance.sina.com.cn/corp/go.php/vCI_CorpInfo/stockid/600000.phtml')]:
        time.sleep(1.2);r=requests.get(url,headers={'User-Agent':'Mozilla/5.0'},timeout=(6,22));r.raise_for_status();r.encoding='gb18030' if name.startswith('sina') else 'utf-8'
        atomic(BASE/'sources'/(name+'.json'),{'source':url,'text':r.text})
        keywords=['更名','名称变更','简称变更'] if name.startswith('sse') else ['证券简称更名历史']
        print(json.dumps({'id':name,'hits':{word:[r.text[max(0,m.start()-300):m.start()+500] for m in list(re.finditer(word,r.text))[:3]] for word in keywords}},ensure_ascii=True),flush=True)

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--job',choices=['probe','sse-suspensions','szse-listing','remaining-probes'],required=True);a=p.parse_args()
    {'probe':probe,'sse-suspensions':sse_suspensions,'szse-listing':szse_listing,'remaining-probes':remaining_probes}[a.job]()
