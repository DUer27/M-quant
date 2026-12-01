"""探测全市场逐日状态及批量分红接口，避免逐股票重复请求。"""
from pathlib import Path
from datetime import datetime,timezone
import json,inspect,socket,sys,re,requests
ROOT=Path(__file__).resolve().parents[1];BASE=ROOT/'outputs/long-backtest/pipeline/sources'
def save(name,value):(BASE/(name+'.json')).write_text(json.dumps(value,ensure_ascii=False,indent=2),encoding='utf-8')
def main():
    import akshare as ak
    source=inspect.getsource(ak.stock_fhps_em);(BASE/'akshare-dividend-adapter.txt').write_text(source,encoding='utf-8')
    print(json.dumps({'dividendAdapter':source},ensure_ascii=True),flush=True)
    url='https://datacenter-web.eastmoney.com/api/data/v1/get'
    params={'reportName':'RPT_SHAREBONUS_DET','columns':'ALL','filter':"(EX_DIVIDEND_DATE>='2023-01-01')(EX_DIVIDEND_DATE<='2025-12-31')",'pageSize':'500','pageNumber':'1','sortColumns':'EX_DIVIDEND_DATE','sortTypes':'1','source':'WEB','client':'WEB'}
    try:
        r=requests.get(url,params=params,headers={'User-Agent':'Mozilla/5.0'},timeout=(5,14));value=r.json()
        save('eastmoney-dividend-bulk-probe',{'url':r.url,'status':r.status_code,'parameters':params,'data':value,'retrievedAt':datetime.now(timezone.utc).isoformat()})
        print(json.dumps({'dividendBulk':{k:v for k,v in value.items() if k!='result'},'resultKeys':list((value.get('result') or {}).keys()),'resultInfo':{k:v for k,v in (value.get('result') or {}).items() if k!='data'},'sample':(value.get('result') or {}).get('data',[])[:2]},ensure_ascii=True),flush=True)
    except Exception as e:print(json.dumps({'dividendError':str(e)},ensure_ascii=True),flush=True)
    import baostock as bs
    socket.setdefaulttimeout(12);login=bs.login()
    if login.error_code!='0':raise ValueError('baostock login failed')
    try:
        for date in ['2023-01-03','2024-01-02','2025-12-31']:
            q=bs.query_all_stock(day=date);rows=[]
            while q.error_code=='0' and q.next():rows.append(dict(zip(q.fields,q.get_row_data())))
            save('baostock-all-stock-'+date,{'source':'baostock.query_all_stock','requestedDate':date,'errorCode':q.error_code,'fields':q.fields,'rows':rows})
            print(json.dumps({'date':date,'rows':len(rows),'fields':q.fields,'sample':[r for r in rows if r['code'] in ['sh.600000','sh.600112','sz.000004','sh.600520']]},ensure_ascii=True),flush=True)
    finally:bs.logout()
if __name__=='__main__':main()
