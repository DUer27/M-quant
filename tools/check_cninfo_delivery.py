"""只读核对首次采集范围、原始索引、主/备 PDF 指纹。归档完整与财务可用分别判断。"""
import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone, timedelta

from cache_cninfo_statement_pages import DATA, ROOT, DOWNLOAD, INDEX, AUDIT, atomic, read, sha256


def inventory(m):
    inventory = {}
    for company in m['sources']:
        for r in company['reports']:
            key=company['code']+'-'+r['period']
            if key in inventory:
                raise ValueError('重复证券及报告期 '+key)
            inventory[key]=[(v['announcementId'],v['source'],v['title'],r['publishedDate']) for v in [r,*r['alternateOriginals']]]
    return inventory


def check_pdf(v):
    f=ROOT/v['file']
    if not f.is_file():
        return 'missing'
    with f.open('rb') as stream:
        if stream.read(4)!=b'%PDF':
            return 'bad_header'
        stream.seek(max(0,f.stat().st_size-8192))
        if b'%%EOF' not in stream.read():
            return 'bad_eof'
    return None if sha256(f)==v['sha256'] else 'hash_mismatch'


def main():
    payload=DOWNLOAD.read_bytes()
    snapshot=hashlib.sha256(payload).hexdigest()
    m=json.loads(payload)
    origin=INDEX.read_bytes()
    index_hash=hashlib.sha256(origin).hexdigest()
    index=json.loads(origin)
    expected=inventory(index)
    pages={s['code']:s['indexSources'] for s in index['sources']}
    actual=inventory(m)
    securities={c for row in read(DATA/'memberships/000300.json')['memberships'].values() for c in row}
    keys=[s['code'] for s in m['sources']]
    pdfs,errors,alt,index_pages=[],[],0,[]
    for s in m['sources']:
        base=DATA/'raw/financials/cninfo-originals'/s['code']
        if s['indexSources']!=pages.get(s['code']):
            errors.append([s['code'],'index_inventory_differs'])
        if read(base/'manifest.json')!=s:
            errors.append([s['code'],'security_manifest_differs'])
        for source in s['indexSources']:
            index_pages.append(source)
            if sha256(ROOT/source['file'])!=source['sha256']:
                errors.append([source['file'],'index_hash_mismatch'])
        for r in s['reports']:
            if r['requiresOriginalComparison']:
                alt+=1
            if bool(r['alternateOriginals'])!=r['requiresOriginalComparison']:
                errors.append([r['announcementId'],'invalid_alternate_flag'])
            for v in [r,*r['alternateOriginals']]:
                if not v.get('pdfCollected') or not v.get('file') or not v.get('sha256'):
                    errors.append([v['announcementId'],'missing_pdf'])
                    continue
                if ROOT/v['file'] != base/(r['period']+'-'+v['announcementId']+'.pdf'):
                    errors.append([v['file'],'identity_mismatch'])
                    continue
                pdfs.append(v)
    with ThreadPoolExecutor(max_workers=4) as pool:
        for v,error in zip(pdfs,pool.map(check_pdf,pdfs)):
            if error:
                errors.append([v['file'],error])
    missing=sorted(expected.keys()-actual.keys())
    mismatched=sorted(k for k in actual if expected.get(k)!=actual[k])
    ready=(m['status']=='original_pdfs_collected' and not m['failures'] and not errors and
           set(keys)==securities and len(keys)==369 and len(expected)==7152 and alt==54 and len(pdfs)==7206
           and not missing and not mismatched and snapshot==sha256(DOWNLOAD) and index_hash==sha256(INDEX))
    status=dict(checkedAt=datetime.now(timezone(timedelta(hours=8))).isoformat(),
        status='verified_original_inventory_only' if ready else 'pending',
        originalStatus=m['status'],downloadSha256=snapshot,indexSha256=index_hash,
        originalManifest=DOWNLOAD.relative_to(ROOT).as_posix(),securities=len(keys),indexPages=len(index_pages),
        mainReports=len(actual),multiVersionGroups=alt,filesChecked=len(pdfs),uniqueHashes=len({v['sha256'] for v in pdfs}),
        missing=missing,identityMismatches=mismatched,failures=m['failures'],fileErrors=errors,
        note='仅证明最初索引内的文件齐备。证券归属、跨版本内容、公告遗漏与逐日指标在独立复核中判断。',
        indicatorsReady=False,backtestExecuted=False)
    atomic(AUDIT/'delivery.json',status)
    if ready:
        checkpoint=ROOT/'outputs/savepoints'/('cninfo-inventory-verified-'+snapshot[:12]+'.json')
        if not checkpoint.exists():
            atomic(checkpoint,status)
    print(json.dumps(status,ensure_ascii=False)[:700],flush=True)
    return ready


if __name__=='__main__':
    raise SystemExit(0 if main() else 1)

