"""从上交所官方年鉴提取历史年末证券简称锚点；只产生锚点，不跨年猜测日状态。"""
from pathlib import Path
from datetime import datetime,timezone
from collections import Counter
from hashlib import sha256
from pypdf import PdfReader
import json,re,unicodedata,argparse
from annual_alternate_sources import BASE,ROOT,atomic
RAW=BASE/'raw/sh-st'

def normalize(name):return re.sub(r'\s+','',unicodedata.normalize('NFKC',name)).upper().translate(str.maketrans({'∗':'*','⋆':'*','﹡':'*'}))
def classify(name):
    n=re.sub(r'^(?:(?:XD|XR|DR))+','',normalize(name))
    if not n or n.startswith('退市') or n.endswith('退'):return None,'trading_phase_requires_verification'
    if re.match(r'^(?:S|G)?\*ST',n):return '1','delisting_risk_warning_other_risk_unspecified'
    if re.match(r'^(?:S|G)?ST',n):return '1','other_risk_warning'
    return '0','no_st_prefix_in_official_year_end_name'

def extract(volume_year,render=False):
    path=RAW/('sse-yearbook-'+str(volume_year)+'.pdf');receipt=json.loads(path.with_suffix('.receipt.json').read_text(encoding='utf-8'))
    if sha256(path.read_bytes()).hexdigest()!=receipt['sha256']:raise ValueError('年鉴哈希不匹配')
    year=volume_year-1;reader=PdfReader(path);notes='\n'.join(reader.pages[i].extract_text() or '' for i in range(min(12,len(reader.pages))))
    compact=re.sub(r'\s+','',notes)
    if not re.search('统计日期:'+str(year)+'年1月1日',compact):raise ValueError('年鉴统计年度无法核实')
    records={};pages=[];duplicates=[];active=False
    for i in range(600,min(790,len(reader.pages))):
        text=reader.pages[i].extract_text() or '';header=re.sub(r'\s+','',text)
        relevant='上市公司基本信息' in header or 'ListedCompaniesin'+str(year) in header
        if not relevant:
            if active:break
            continue
        active=True;page_rows=0
        for line in text.splitlines():
            match=re.match(r'^((?:6|9)\d{5})\s+(.+?)\s+[-−]?\d[\d,\s]*\.\s*\d',line)
            if not match:continue
            code,name=match[1],match[2].strip();flag,kind=classify(name)
            record={'code':code,'securityName':name,'normalizedName':normalize(name),'isST':flag,'riskHint':kind,'asOfDate':str(year)+'-12-31','pdfPage':i+1,'source':receipt['source'],'sourceSha256':receipt['sha256'],'rawLine':line,'availableAt':None,'availabilityNote':'年鉴核实的是年末历史事实；公告发布时刻与状态切换日期另由正式事件补证'}
            if code in records:
                if records[code]['normalizedName']!=record['normalizedName']:raise ValueError('同年鉴证券简称重复冲突：'+code)
                duplicates.append(code)
            records[code]=record;page_rows+=1
        if not page_rows:raise ValueError('基本信息表页无法提取证券行：'+str(i+1))
        pages.append({'pdfPage':i+1,'rows':page_rows})
    if len(records)<1800:raise ValueError('提取数量异常，禁止把不完整表当作全市场锚点')
    result={'schema':'sse-year-end-name-anchors.v1','volumeYear':volume_year,'asOfYear':year,'source':receipt['source'],'sourceSha256':receipt['sha256'],'sourceNotes':notes,'tablePages':pages,'duplicateRowsRemoved':duplicates,'records':list(records.values()),'counts':dict(Counter(str(r['isST']) for r in records.values())),'note':'仅年末锚点，不代表整年状态；不把其日期向前后任意延伸。'}
    atomic(BASE/('sh-st-anchors-'+str(year)+'.json'),result)
    if render:
        import pypdfium2 as pdfium
        folder=RAW/'review';folder.mkdir(exist_ok=True);document=pdfium.PdfDocument(path)
        sample=next((r for r in records.values() if r['isST']=='1' and '*' in r['normalizedName']),next(iter(records.values())))
        for tag,number in [('first',pages[0]['pdfPage']),('st-sample',sample['pdfPage']),('last',pages[-1]['pdfPage'])]:document[number-1].render(scale=1.5).to_pil().save(folder/(str(volume_year)+'-'+tag+'.png'))
        document.close()
    print(json.dumps({'volumeYear':volume_year,'asOfYear':year,'rows':len(records),'tablePages':pages,'states':result['counts'],'sampleSt':[r for r in records.values() if r['isST']=='1'][:3]},ensure_ascii=True)[:4000],flush=True)
    return result

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--render',action='store_true');p.add_argument('--reclassify',action='store_true');a=p.parse_args()
    if a.reclassify:
        results=[]
        for y in (2022,2023,2024):
            path=BASE/('sh-st-anchors-'+str(y)+'.json');result=json.loads(path.read_text(encoding='utf-8'))
            for row in result['records']:row['isST'],row['riskHint']=classify(row['securityName'])
            result['counts']=dict(Counter(str(r['isST']) for r in result['records']));atomic(path,result);results.append(result)
    else:results=[extract(y,a.render) for y in (2023,2024,2025)]
    master=json.loads((BASE/'security-master.json').read_text(encoding='utf-8'));targets=set(master['targetCodes']);stocks={s['code']:s for s in master['records'] if s['code'] in targets and s['exchange']=='sh'}
    calendar=json.loads((ROOT/'outputs/live-market-data/history-backfill/calendar.json').read_text(encoding='utf-8'))['dates'];anchors=[]
    for result in results:
        session=max(d for d in calendar if d<=str(result['asOfYear'])+'-12-31')
        for row in result['records']:
            if row['code'] in stocks and stocks[row['code']]['listed_date']<=session and (not stocks[row['code']].get('delisted_date') or session<stocks[row['code']]['delisted_date']):anchors.append({**row,'sessionDate':session})
    atomic(BASE/'sh-st-anchors.json',{'schema':'annual-sh-st-anchors.v1','targetStocks':len(stocks),'rows':anchors,'scope':'2022、2023、2024年末公开历史简称锚点，仅对应交易日有效','unknownIsNotNormal':True,'canRunBacktest':False})
    print(json.dumps({'anchorsSaved':len(anchors),'shTargetStocks':len(stocks),'baselineStocks':sum(r['asOfDate']=='2022-12-31' for r in anchors)},ensure_ascii=True),flush=True)
