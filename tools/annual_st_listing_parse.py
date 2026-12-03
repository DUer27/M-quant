"""从已下载上市公告核对代码、当时简称与上市日期，形成上市起点状态事实。"""
from datetime import datetime,timezone
from hashlib import sha256
from pathlib import Path
import json,re,argparse
from annual_alternate_sources import BASE,atomic
from annual_sh_st_parse import compact,valid_name,DATE
from annual_status_events import st_flag

def parse_listing(text,code,listed):
    c=compact(text);name=None;name_proof=None
    for m in re.finditer(r'(?:股票|证券)简称[：:]\s*([^\n\r:：,，;；]{1,35})',text):
        raw=re.split(r'股票代码|证券代码|[。|]',m[1])[0];raw=re.split(r'\s{3,}',raw.strip())[0];candidate=valid_name(raw)
        if candidate:name=candidate;name_proof=m[0];break
    if name is None:
        m=re.search(r'(?:股票|证券)简称(?:为|[:：])[“"]?([A-Z*\-\u4e00-\u9fff]{1,16})(?=[”"，,。;；(])',c)
        if m and valid_name(m[1]):name=valid_name(m[1]);name_proof=m[0]
    dates=[]
    for m in re.finditer(DATE,c):
        day=f'{m[1]}-{int(m[2]):02d}-{int(m[3]):02d}'
        if day==listed and '上市' in c[max(0,m.start()-60):m.end()+60]:dates.append(c[max(0,m.start()-50):m.end()+50])
    issues=[]
    digits=r'\s*'.join(re.escape(x) for x in code)
    identity=re.search(r'(?:股票|证券)\s*代码\s*(?:为)?\s*[：:]?\s*[“"]?\s*'+digits+r'(?!\d)',text)
    if identity is None:issues.append('listing_code_not_verified')
    if name is None or st_flag(name) is None:issues.append('listing_short_name_not_verified')
    if not dates:issues.append('listing_date_not_verified')
    return {'code':code,'date':listed,'name':name,'isST':st_flag(name),'proof':{'shortName':name_proof,'listingDate':dates[:2],'securityCode':identity[0] if identity else None},'issues':issues}

def build(render=False):
    from pypdf import PdfReader
    path=BASE/'st-listing-pdf-manifest.json';manifest=json.loads(path.read_text(encoding='utf-8'));rows=[];bad=[]
    extra=BASE/'sz-st-old-ipo-evidence.json'
    if extra.exists():manifest['records'].extend(json.loads(extra.read_text(encoding='utf-8'))['records'])
    for i,item in enumerate(manifest['records']):
        pdf=BASE/item['localPdf']
        if sha256(pdf.read_bytes()).hexdigest()!=item['receipt']['sha256']:raise ValueError('上市公告PDF哈希不一致')
        txt=pdf.with_suffix('.txt');text=txt.read_text(encoding='utf-8') if txt.exists() else ''
        row=parse_listing(text,item['secCode'],item['listedDate']) if text else {'issues':['not_read']}
        if row['issues']:
            reader=PdfReader(pdf);text='\n'.join(p.extract_text() or '' for p in reader.pages[:min(12,len(reader.pages))]);txt.write_text(text,encoding='utf-8');row=parse_listing(text,item['secCode'],item['listedDate'])
            if row['issues'] and len(reader.pages)>12:
                text+='\n'+'\n'.join(p.extract_text() or '' for p in reader.pages[12:]);txt.write_text(text,encoding='utf-8');row=parse_listing(text,item['secCode'],item['listedDate'])
        row.update(announcementId=item['announcementId'],publishedDate=item['adjunctUrl'].split('/')[1],source=item['receipt']['source'],sourceSha256=item['receipt']['sha256'],localPdf=item['localPdf'],exchange=item.get('exchange','sh'))
        if row['issues']:bad.append(row)
        else:rows.append(row)
        if (i+1)%30==0:print(json.dumps({'stage':'parse_listing_origins','processed':i+1,'verified':len(rows),'needsReview':len(bad)}),flush=True)
    out={'schema':'annual-st-listing-anchors.v1','rows':rows,'needsReview':bad,'updatedAt':datetime.now(timezone.utc).isoformat(),'complete':manifest['complete'] and not bad,'sourceKind':'issuer_ipo_listing_announcement'}
    atomic(BASE/'st-listing-anchors.json',out)
    if render and rows:
        import pypdfium2 as pdfium
        for row in [rows[0],next((r for r in rows if r['code'].startswith('688')),rows[0])]:
            document=pdfium.PdfDocument(BASE/row['localPdf'])
            for page in range(min(2,len(document))):document[page].render(scale=1.4).to_pil().save(BASE/'raw/sh-st/review'/('listing-'+row['code']+'-'+str(page+1)+'.png'))
            document.close()
    print(json.dumps({'listingAnchors':len(rows),'needsReview':[{k:r[k] for k in ['code','name','date','issues']} for r in bad],'complete':out['complete']},ensure_ascii=True),flush=True);return out

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--render',action='store_true');a=p.parse_args();build(a.render)
