"""针对尚未满足的字段做小范围真实来源验证；不发布回测准入。"""
import argparse
import importlib
import json
from pathlib import Path

from annual_completion_sources import Sources, ROOT, WORK


def raw_first():
    module=importlib.import_module('akshare.stock.stock_zh_a_sina')
    decoder=module.py_mini_racer.MiniRacer()
    try:
        decoder.eval(module.hk_js_decode)
        for code in ('301059','688287','301192','301321'):
            path=ROOT/'outputs/live-market-data/history-archive/raw/sina'/(code+'.txt')
            if not path.exists():
                continue
            text=path.read_text(encoding='utf-8')
            encoded=text.split('=',1)[1].split(';',1)[0].strip().strip('"')
            rows=decoder.call('d',encoded)
            print(json.dumps({'code':code,'firstRows':rows[:2]},ensure_ascii=True))
    finally:
        decoder.close()


def cninfo():
    module=importlib.import_module('akshare.stock.stock_dividend_cninfo')
    decoder=module.py_mini_racer.MiniRacer()
    try:
        decoder.eval(module._get_file_content_ths('cninfo.js'))
        token=decoder.call('getResCode1')
        source=Sources()
        value=source.fetch('cninfo-dividend-301059','https://webapi.cninfo.com.cn/api/sysapi/p_sysapi1139',
            {'scode':'301059'},'https://webapi.cninfo.com.cn/',method='POST',
            extra_headers={'Accept-Enckey':token,'Origin':'https://webapi.cninfo.com.cn','X-Requested-With':'XMLHttpRequest'})
        data=value.get('data') or {}
        print(json.dumps({'keys':list(data),'data':data},ensure_ascii=True)[:7000])
    finally:
        decoder.close()


def rules():
    import re
    source=Sources()
    jobs=[('bse-delisting-notices','https://np-anotice-stock.eastmoney.com/api/security/ann',
        {'page_size':'50','page_index':'1','ann_type':'A','client_source':'web','stock_list':'920680',
         'begin_time':'2025-12-01','end_time':'2025-12-11'}),
        ('ipo-registration-rules-search','https://www.bing.com/search',
         {'q':'site.sse.com.cn 2023 主板 新股 前五个交易日 不设 涨跌幅限制 44%'})]
    for name,url,params in jobs:
        try:
            value=source.fetch(name,url,params)
            if 'data' in value:
                print(json.dumps({'id':name,'data':value['data']},ensure_ascii=True)[:9000])
            else:
                from bs4 import BeautifulSoup
                soup=BeautifulSoup(value['text'],'html.parser')
                links=[{'text':a.get_text(' ',strip=True),'href':a.get('href')} for a in soup.select('li.b_algo h2 a')]
                print(json.dumps({'id':name,'links':links[:7]},ensure_ascii=True))
        except Exception as error:
            print(json.dumps({'id':name,'error':str(error)[:250]}))


def bse_pdf_metadata():
    source=Sources()
    params={'pageNum':'1','pageSize':'30','column':'bj','plate':'bj','tabName':'fulltext','stock':'',
        'searchkey':'广道','category':'','seDate':'2025-12-01~2025-12-11','sortName':'time','sortType':'asc','isHLtitle':'false'}
    value=source.fetch('bse-guangdao-cninfo-index','https://www.cninfo.com.cn/new/hisAnnouncement/query',
        params,'https://www.cninfo.com.cn/',method='POST',form=True)
    print(json.dumps(value.get('data') or {},ensure_ascii=True)[:9500])


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--cninfo',action='store_true')
    parser.add_argument('--rules',action='store_true')
    parser.add_argument('--bse-pdf',action='store_true')
    args=parser.parse_args()
    bse_pdf_metadata() if args.bse_pdf else rules() if args.rules else cninfo() if args.cninfo else raw_first()
