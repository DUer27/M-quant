"""巨潮首次公告分页独立复采。复用本次校验通过的缓存，不改原始下载或提取目录。"""
import argparse
import hashlib
import json
import re
import time
from datetime import datetime, timezone
from pathlib import Path

import requests

from strategy_pool_history import DATA, ROOT, read, sha256, symbol_aliases
from collect_cninfo_original_reports import CATEGORY
from prepare_ohlcv_pool_backtests import atomic
from supplement_cninfo_periods import DEST as SUPP, INDEX, BASE, SEARCH, HOST, period_hint, publication


OUT = ROOT/'outputs/audits/recollect-20261214/cninfo'
MAIN = DATA/'cninfo-original-pdfs-manifest.json'
HEADERS = {'User-Agent':'Mozilla/5.0','Referer':'https://www.cninfo.com.cn/'}
ALIAS = symbol_aliases()


def now():
    return datetime.now(timezone.utc).isoformat()


def digest(value):
    return hashlib.sha256(json.dumps(value,ensure_ascii=False,sort_keys=True,separators=(',',':')).encode()).hexdigest()


def relative(file):
    return file.relative_to(ROOT).as_posix()


class Transport:
    def __init__(self):
        self.session = requests.Session()
        self.session.headers.update(HEADERS)
        self.last = 0
        self.request_count = 0

    def get_page(self, file, params, allow_empty=False):
        if file.exists():
            payload = read(file)
            if (payload['parameters']!=params or payload['source']!=SEARCH or
                    digest(payload['response'])!=payload['responseSha256']):
                raise ValueError(f'独立复采缓存身份不符 {file}')
            return payload['response']
        for attempt in range(4):
            try:
                time.sleep(max(0,self.last + 0.45 - time.monotonic()))
                self.last = time.monotonic()
                self.request_count += 1
                resp = self.session.post(SEARCH,data=params,timeout=(6,20))
                resp.raise_for_status()
                data = resp.json()
                if allow_empty and data.get('totalAnnouncement')==0 and data.get('announcements') is None:
                    data['announcements']=[]
                if (not isinstance(data.get('announcements'),list) or
                        not isinstance(data.get('totalAnnouncement'),int) or
                        not data['announcements'] and not (allow_empty and data['totalAnnouncement']==0)):
                    raise ValueError('索引空页或格式异常')
                atomic(file,dict(source=resp.url,parameters=params,retrievedAt=now(),
                                 response=data,responseSha256=digest(data)))
                return data
            except (requests.RequestException,ValueError):
                if attempt == 3:
                    raise
                time.sleep(2**(attempt+1))


def collect_one(transport,code,org):
    total, records, pages = None, [], []
    for page in range(1,51):
        params=dict(pageNum=page,pageSize=30,column='sse' if code.startswith('6') else 'szse',
                    tabName='fulltext',stock=code+','+org,category=CATEGORY,
                    seDate='2021-01-01~2025-12-31',isHLtitle='false')
        f=OUT/'pages'/code/f'{page:03d}.json'
        payload=transport.get_page(f,params)
        if total is None:
            total=payload['totalAnnouncement']
        if payload['totalAnnouncement']!=total:
            raise ValueError('分页期间总数变化')
        rows=payload['announcements']
        if any(ALIAS.get(r['secCode'],r['secCode'])!=ALIAS.get(code,code) or
               not '2021-01-01'<=publication(r)<='2025-12-31' for r in rows):
            raise ValueError('证券或披露日不在查询范围内')
        pages.append(dict(file=relative(f),sha256=sha256(f),rows=len(rows)))
        records.extend(rows)
        if len(records)>=total:
            break
    if len(records)!=total or len({r['announcementId'] for r in records})!=total:
        raise ValueError('索引分页数量或唯一公告数不一致')
    return dict(code=code,indexRows=len(records),indexSources=pages)


def collect():
    transport=Transport()
    orgs={r['code']:r['orgId'] for r in read(BASE/'stock-list.json')['stockList']}
    expected=sorted({code for members in read(DATA/'memberships/000300.json')['memberships'].values() for code in members})
    if len(expected)!=369 or set(expected)!={s['code'] for s in read(INDEX)['sources']}:
        raise ValueError('沪深300历史并集或基准索引变动')
    data=dict(status='collecting',startedAt=now(),targetSecurities=len(expected),sources=[],failures=[])
    consecutive=0
    for i,code in enumerate(expected,1):
        try:
            data['sources'].append(collect_one(transport,code,orgs[code]))
            consecutive=0
        except Exception as e:
            data['failures'].append(dict(code=code,error=str(e)))
            print('失败',code,str(e),flush=True)
            consecutive+=1
        data.update(lastUpdate=now(),requests=transport.request_count,processed=i,
                    pages=sum(len(s['indexSources']) for s in data['sources']))
        atomic(OUT/'index.json',data)
        if i%10==0 or i==1 or i==len(expected):
            print(now(),i,code,'pages',data['pages'],'failures',len(data['failures']),flush=True)
        if consecutive>=3:
            break
    data.update(status='complete' if len(data['sources'])==len(expected) else 'incomplete',finishedAt=now())
    atomic(OUT/'index.json',data)


def rows_for(source):
    rows={}
    hashes=[]
    for item in source['indexSources']:
        f=ROOT/item['file']
        if sha256(f)!=item['sha256']:
            raise ValueError('分页缓存改变 '+str(f))
        d=read(f)['response']
        hashes.append(digest(d))
        for row in d['announcements']:
            rows[row['announcementId']]=row
    if len(rows)!=source['indexRows']:
        raise ValueError('原件索引重复或页数不符 '+source['code'])
    return rows,hashes


def focused_queries(net):
    orgs={r['code']:r['orgId'] for r in read(BASE/'stock-list.json')['stockList']}
    targets={}
    for source in read(SUPP/'manifest.json')['sources']:
        for row in source['reports']:
            if row['indexSource']['file'].startswith(relative(SUPP/'index')):
                targets[source['code'],row['period']]=row
    for row in read(SUPP/'unresolved.json')['excluded']:
        if '取消' in row['title']:
            targets[row['code'],row['period']]=row
    targets['600837','2024Q4']=None
    evidence=[]
    for (code,period),row in sorted(targets.items()):
        dates=row['publishedDate']+'~'+row['publishedDate'] if row else '2025-01-01~2025-04-30'
        params=dict(pageNum=1,pageSize=30,column='sse' if code.startswith('6') else 'szse',
                    tabName='fulltext',stock=code+','+orgs[code],seDate=dates,isHLtitle='false',
                    searchkey='' if row else '年度报告')
        records,files=[],[]
        try:
            for page in range(1,41):
                params['pageNum']=page
                f=OUT/'focused'/f'{code}-{period}-{page:02d}.json'
                result=net.get_page(f,params,allow_empty=True)
                files.append(dict(file=relative(f),sha256=sha256(f)))
                records+=result['announcements']
                if len(records)>=result['totalAnnouncement']:
                    break
            if len(records)!=result['totalAnnouncement'] or len({r['announcementId'] for r in records})!=len(records):
                raise ValueError('针对性补查分页不完整')
            if any(r['secCode']!=code for r in records):
                raise ValueError('针对性补查证券身份不符')
            related=[r for r in records if period_hint(r['announcementTitle'],publication(r))==period]
            evidence.append(dict(code=code,period=period,files=files,matched=related,queriedRows=len(records),
                                 existingId=row['announcementId'] if row else None,
                                 sameId=bool(row and any(v['announcementId']==row['announcementId'] for v in records))))
        except Exception as exc:
            evidence.append(dict(code=code,period=period,files=files,error=str(exc)))
        atomic(OUT/'focused.json',evidence)
    return evidence


def download_new(net,code,period,row):
    aid=row['announcementId']
    path=row['adjunctUrl']
    if not re.fullmatch(r'finalpage/\d{4}-\d\d-\d\d/\d+\.[Pp][Dd][Ff]',path) or Path(path).stem!=aid:
        raise ValueError('公告 URL 或 ID 不能确认')
    f=OUT/'pdfs'/code/(aid+'.pdf')
    if not f.exists():
        time.sleep(0.6)
        response=net.session.get(HOST+path,timeout=(6,45))
        response.raise_for_status()
        if not response.content.startswith(b'%PDF') or b'%%EOF' not in response.content[-4096:]:
            raise ValueError('附件非完整 PDF')
        f.parent.mkdir(parents=True,exist_ok=True)
        part=f.with_suffix('.part')
        part.write_bytes(response.content)
        part.replace(f)
    return dict(code=code,period=period,title=row['announcementTitle'],announcementId=aid,source=HOST+path,
                publishedDate=publication(row),file=relative(f),sha256=sha256(f),requiresOriginalComparison=True)


def verify_sse_supplements(net, selected):
    reports=[]
    for (code,aid),record in selected.items():
        if not aid.startswith('Sina'):
            continue
        src=ROOT/record['indexSource']['file']
        if sha256(src)!=record['indexSource']['sha256']:
            raise ValueError('上交所补充索引来源指纹不符')
        f=OUT/'focused'/f'{code}-sse.json'
        try:
            if not f.exists():
                params=read(src)['parameters']
                time.sleep(0.5)
                r=net.session.get('https://query.sse.com.cn/security/stock/queryCompanyBulletin.do',params=params,
                                  headers={'Referer':'https://www.sse.com.cn/'},timeout=(5,20))
                r.raise_for_status()
                atomic(f,dict(parameters=params,source=r.url,retrievedAt=now(),response=r.json()))
            rows=read(f)['response']['result']
            matched=[row for row in rows if row['SECURITY_CODE']==code and row['SSEDATE']==record['publishedDate']
                     and row['TITLE']==record['title'] and row['URL']==record['indexSource']['exchangePath']]
            reports.append(dict(code=code,id=aid,title=record['title'],publishedDate=record['publishedDate'],
                                confirmed=len(matched)==1,file=relative(f),sha256=sha256(f)))
        except Exception as exc:
            reports.append(dict(code=code,id=aid,error=str(exc),confirmed=False))
    atomic(OUT/'sse.json',reports)
    return reports


def compare(focused=False):
    net=Transport()
    current=read(OUT/'index.json')
    before={s['code']:s for s in read(INDEX)['sources']}
    original=read(MAIN)['sources']
    supplements=read(SUPP/'manifest.json')['sources']
    assigned={(s['code'],v['announcementId']):v for s in original for r in s['reports'] for v in [r,*r['alternateOriginals']]}
    cached={(r['code'],r['announcementId']):r for r in read(SUPP/'candidates.json')['records']}
    baseline={(s['code'],r['period']):r for s in original+supplements for r in s['reports']}
    selected={(s['code'],v['announcementId']):v for s in supplements for r in s['reports'] for v in [r,*r['alternateOriginals']]}
    fresh,changed,removed,requests,late,unknown={},[],[],[],[],[]
    previous_rows,current_rows,unchanged_pages=0,0,0
    for source in current['sources']:
        code=source['code']
        past,oldhashes=rows_for(before[code])
        rows,hashes=rows_for(source)
        previous_rows+=len(past)
        current_rows+=len(rows)
        unchanged_pages+=sum(a==b for a,b in zip(oldhashes,hashes))
        fresh.update({(code,k):row for k,row in rows.items()})
        changed.extend(dict(code=code,before=past[k],after=rows[k]) for k in sorted(rows.keys()&past.keys()) if past[k]!=rows[k])
        removed.extend(dict(code=code,row=past[k]) for k in sorted(past.keys()-rows.keys()))
        requests.extend(dict(code=code,row=rows[k]) for k in sorted(rows.keys()-past.keys()))
    online_ids=set(fresh)
    focused_rows=focused_queries(net) if focused else read(OUT/'focused.json') if (OUT/'focused.json').exists() else []
    sse=verify_sse_supplements(net,selected) if focused else read(OUT/'sse.json') if (OUT/'sse.json').exists() else []
    for entry in focused_rows:
        for source in entry['files']:
            if sha256(ROOT/source['file'])!=source['sha256']:
                raise ValueError('补查原件指纹不符')
        for row in entry.get('matched',[]):
            fresh.setdefault((entry['code'],row['announcementId']),row)
    added,errors=[],[]
    for key,row in fresh.items():
        code,aid=key
        if key in assigned or key in cached:
            continue
        title=row['announcementTitle']
        day=publication(row)
        period=period_hint(title,day)
        if not period or re.search(r'取消|已撤|修订|修正|更正|更新(?!前)|补充|说明|公告|预告|摘要|正文|业绩|专项|独立|审计|意见|英文|风险|环保|合规',title):
            continue
        existing=baseline.get((code,period))
        if existing and day>existing['publishedDate']:
            late.append(dict(code=code,period=period,id=aid,title=title,day=day,original=existing['publishedDate']))
            continue
        if code=='601318' and '平安银行' in title:
            continue
        if not re.search(r'(?:年度报告|半年度报告|季[度]?报告|年报|中期报告|A股报告)',title):
            unknown.append(dict(code=code,period=period,id=aid,title=title))
            continue
        try:
            new=download_new(net,code,period,row)
            new['previousId']=existing['announcementId'] if existing else None
            added.append(new)
        except Exception as exc:
            errors.append(dict(code=code,period=period,id=aid,error=str(exc)))
    document_issues=[]
    for key,old in {**assigned,**selected}.items():
        src=fresh.get(key)
        if src and (old['source']!=HOST+src['adjunctUrl'] or old['title']!=src['announcementTitle'] or
                    old.get('publishedDate',publication(src))!=publication(src)):
            document_issues.append(dict(code=key[0],id=key[1],old=old,current=src))
    details=dict(addedRows=requests,removedRows=removed,changedRows=changed,
                 changedDocumentMetadata=document_issues,missingOriginalKeys=sorted(assigned.keys()-online_ids),
                 supplementalKeysNotInRegularIndex=sorted(selected.keys()-online_ids),
                 supplementalKeysNotInCNInfo=sorted(selected.keys()-fresh.keys()),
                 laterDisclosuresExcluded=late,requiresReview=unknown,
                 downloadedCandidates=added,downloadFailures=errors)
    rechecked_sse={(r['code'],r['id']) for r in sse if r['confirmed']}
    details['missingAfterSupplementCheck']=sorted(selected.keys()-fresh.keys()-rechecked_sse)
    details['cancelledUnchanged']=[dict(code=x['code'],period=x['period'],announcementId=x['existingId']) for x in focused_rows
                                   if x.get('sameId') and any(r['announcementId']==x['existingId'] and '取消' in r['announcementTitle']
                                                              for r in x.get('matched',[]))]
    atomic(OUT/'differences.json',details)
    summary=dict(schema='mquant-cninfo-recollect.v1',status=current['status'],startedAt=current['startedAt'],
                 finishedAt=current.get('finishedAt'),checkedAt=now(),securities=len(current['sources']),
                 failures=current['failures'],pages=current['pages'],unchangedPages=unchanged_pages,
                 oldRows=previous_rows,newRows=current_rows,originalPdfs=sum(len(s['reports']) for s in original),
                 alternatePdfs=len(assigned)-sum(len(s['reports']) for s in original),
                 matchingOriginalKeys=len(assigned.keys() & online_ids),supplementalPeriods=sum(len(s['reports']) for s in supplements),
                 supplementalPdfs=len(selected),matchedSupplementalKeysRegular=len(selected.keys() & online_ids),
                 matchedSupplementalKeysFocused=len(selected.keys() & fresh.keys()),distinctPeriods=len(baseline),
                 supplementalKeysConfirmedSSE=len(rechecked_sse),sseFailures=[r for r in sse if not r['confirmed']],
                 focusedQueries=len(focused_rows),focusedFailures=[r for r in focused_rows if 'error' in r],
                 counts={key:len(value) for key,value in details.items()},
                 usableNewPdfs=0 if not added else None, replacedOriginalFiles=False,backtestExecuted=False,
                 hashes={relative(f):sha256(f) for f in [INDEX,MAIN,SUPP/'manifest.json',SUPP/'candidates.json',
                         OUT/'index.json',OUT/'differences.json',Path(__file__).resolve()] +
                         ([OUT/'focused.json'] if focused_rows else []) + ([OUT/'sse.json'] if sse else [])})
    atomic(OUT/'summary.json',summary)
    print(json.dumps(summary,ensure_ascii=False),flush=True)


if __name__=='__main__':
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--collect',action='store_true')
    cli.add_argument('--compare',action='store_true')
    cli.add_argument('--focused',action='store_true')
    args=cli.parse_args()
    if args.collect:
        collect()
    if args.compare:
        compare(args.focused)
