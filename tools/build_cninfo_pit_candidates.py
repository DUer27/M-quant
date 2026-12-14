"""由首次披露原件生成候选季度指标及历史截面。原件识别/缺项复核前不发布策略快照。"""
from __future__ import annotations

import bisect
import hashlib
import json
import sqlite3
from pathlib import Path
from collections import Counter,defaultdict
from concurrent.futures import ThreadPoolExecutor
from cache_cninfo_statement_pages import ROOT, DATA, INDEX, DOWNLOAD, AUDIT, STORE, read, sha256, atomic
from parse_cninfo_consolidated import TABLES,SUPPLEMENT,REQUIRED,reports
from financial_indicator_math import financial_indicators, load_share_history, lookup_quarter_shares, INDICATOR_FIELDS


def offset(period,k):
    year,q=divmod(int(period[:4])*4+int(period[-1])-1-k,4)
    return str(year)+'Q'+str(q+1)


def candidate(rows, key):
    code,period=key
    current=rows[key]
    day=current['publishedDate']
    related=[]
    for k in (1,4,5):
        r=rows.get((code,offset(period,k)))
        related.append(r if r and r['publishedDate']<=day else {})
    facts=financial_indicators(current,*related)
    if facts.get('gross_profit_margin') is not None and facts['gross_profit_margin']>100:
        facts['gross_profit_margin']=None
    return facts


def reconcile(items):
    """选取多全文都有且逐项相同的数。遗漏或冲突保留复查，不按公告编号排序裁决。"""
    common,problems={},{}
    for k in REQUIRED:
        values=[it.get(k,{}).get('value') for it in items]
        if None in values:
            problems[k]='missing'
        elif len(set(values))>1:
            problems[k]='conflict'
        else:
            common[k]=values[0]
    return common,problems


def collect(task):
    code,r,version,resolution,recovered=task
    pdfs=[r,*r.get('alternateOriginals',[])]
    if resolution:
        hashes={v['announcementId']:v['sha256'] for v in pdfs}
        if hashes!={resolution['keepId']:resolution['keepSha256'],resolution['rejectId']:resolution['rejectSha256']}:
            raise ValueError('封面比对来源不匹配 '+code+r['period'])
        pdfs=[v for v in pdfs if v['announcementId']==resolution['keepId']]
    tables=[]
    identities=[]
    for v in pdfs:
        f=TABLES/code/(v['announcementId']+'.json')
        if not f.exists():
            return code,r,{},dict.fromkeys(REQUIRED,'pending'),[]
        raw=f.read_bytes()
        t=json.loads(raw)
        if t['parserSha256']!=version or t['pdfSha256']!=v['sha256'] or t['code']!=code or t['period']!=r['period'] or t['announcementId']!=v['announcementId']:
            raise ValueError('报表身份或版本不匹配 '+str(f))
        additions=recovered.get(code+'-'+v['announcementId'])
        meta=dict(announcementId=v['announcementId'],sha256=v['sha256'],tableSha256=hashlib.sha256(raw).hexdigest())
        if additions:
            conflicts=set(t['conflicts'])
            net=additions['items'].get('total_net_profit',{})
            if (net.get('method'),len(net.get('components',[]))) in [
                ('three_component_reconciliation',4),('matched_profit_attribution',2)]:
                conflicts.discard('total_net_profit')
            if (additions['period']!=r['period'] or additions['tableSha256']!=meta['tableSha256']
                or additions['pdfSha256']!=v['sha256'] or set(additions['items']).intersection(set(t['items'])|conflicts)):
                raise ValueError('补取证据冲突 '+str(f))
            meta.update(recoveredFields=sorted(additions['items']))
            t['items'].update(additions['items'])
        tables.append(t['items'])
        identities.append(meta)
    common,problems=reconcile(tables)
    if code=='601318' and '平安银行' in r['title']:
        common,problems={},dict.fromkeys(REQUIRED,'wrong_issuer')
    return code,r,common,problems,identities


def available_period(entries, day):
    # 仅有披露日期，没有真实时分时，要到下一交易日才使用。
    idx=bisect.bisect_left(entries,(day,))-1
    return entries[idx][1] if idx>=0 else None


def build():
    from recover_cninfo_financials import OUT, versions
    recovered_bytes=OUT.read_bytes()
    recovery=json.loads(recovered_bytes)
    if recovery['versions']!=versions():
        raise ValueError('补取程序有变动，先运行 recover_cninfo_financials.py')
    recovered=recovery['records']
    parser_hash=sha256(Path(__file__).with_name('parse_cninfo_consolidated.py'))
    payload=DOWNLOAD.read_bytes()
    download=json.loads(payload)
    by_period={(code,r['period']):r for code,r in reports(download)}
    extra=SUPPLEMENT.read_bytes()
    extra_hash=hashlib.sha256(extra).hexdigest()
    cover_data=SUPPLEMENT.with_name('versions.json').read_bytes()
    covers=json.loads(cover_data)
    if covers['sourceIndexSha256']!=sha256(INDEX):
        raise ValueError('封面核验来源索引不匹配')
    decisions={(x['code'],x['period']):x for x in covers['decisions']}
    supplements={(code,r['period']):r for code,r in reports(json.loads(extra))}
    for key,r in supplements.items():
        if key in by_period and r.get('supersedesAnnouncementId')!=by_period[key]['announcementId']:
            raise ValueError('补充原件未指向同一待替换公告 '+str(key))
        for v in [r,*r.get('alternateOriginals',[])]:
            if sha256(ROOT/v['file'])!=v['sha256']:
                raise ValueError('补充原件指纹改变')
    overrides=by_period.keys() & supplements.keys()
    by_period.update(supplements)
    membership=DATA/'memberships/000300.json'
    members=read(membership)['memberships']
    days=sorted(d for d in members if '2023-01-01'<=d<='2025-12-31')
    if len(days)!=727 or any(len(set(members[d]))!=300 for d in days):
        raise ValueError('历史成员覆盖异常')
    share_history=load_share_history(DATA)
    groups,raw_issues,records=[],[],{}
    source_counts=Counter()
    missing_sets=Counter()
    schedule=defaultdict(list)
    with ThreadPoolExecutor(max_workers=8) as pool:
        tasks=[(code,r,parser_hash,decisions.get((code,p)),recovered) for (code,p),r in sorted(by_period.items())]
        for code,r,items,problems,sources in pool.map(collect,tasks):
            p,day=r['period'],r['publishedDate']
            id_list=[v['announcementId'] for v in [r,*r.get('alternateOriginals',[])]]
            if len(id_list)>1:
                decision=decisions.get((code,p))
                groups.append(dict(code=code,period=p,ids=id_list,retainedFields=sorted(items),problems=problems,
                                   coverSelection=decision['keepId'] if decision else None))
            if problems:
                raw_issues.append(dict(code=code,period=p,issues=problems,ids=id_list))
                missing_sets[','.join(problems)]+=1
            source_counts['pending' if not sources else ('empty' if not items else 'partial' if problems else 'complete')]+=1
            row=dict(period=p,publishedDate=day,sources=sources,**items)
            row.update(lookup_quarter_shares(share_history,code,p,day))
            records[code,p]=row
            schedule[code].append((day,p))
    print('tables',source_counts,flush=True)
    for code,seq in schedule.items():
        # 同日两期选最新报告期，迟到的更早报告不回退最新期。
        maximum=''
        seq.sort()
        for i,(date,p) in enumerate(seq):
            maximum=max(maximum,p)
            seq[i]=(date,maximum)
    db=STORE/'candidate-indicators.sqlite'
    tmp=db.with_suffix('.sqlite.tmp')
    if tmp.exists():
        tmp.unlink()
    conn=sqlite3.connect(tmp)
    cols=','.join(field+' REAL' for field in INDICATOR_FIELDS)
    conn.executescript(f'''
    CREATE TABLE quarter(code TEXT,period TEXT,publishedDate TEXT,sourceJson TEXT,{cols},PRIMARY KEY(code,period));
    CREATE TABLE memberDay(date TEXT,code TEXT,period TEXT,complete INTEGER,PRIMARY KEY(date,code));
    CREATE TABLE metadata(name TEXT PRIMARY KEY, value TEXT);
    ''')
    indicators={}
    for (code,p),r in records.items():
        factors=candidate(records,(code,p))
        indicators[code,p]=factors
        conn.execute('INSERT INTO quarter VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
                     (code,p,r['publishedDate'],json.dumps(r,ensure_ascii=False,allow_nan=False),*[factors[k] for k in INDICATOR_FIELDS]))
    by_day={}
    missing=Counter()
    gaps=Counter()
    def generate():
        for d in days:
            n=0
            for code in sorted(members[d]):
                p=available_period(schedule[code],d)
                facts=indicators.get((code,p),{})
                absent=[k for k in INDICATOR_FIELDS if facts.get(k) is None]
                if absent:
                    missing.update(absent)
                    gaps[code,p,tuple(absent)]+=1
                else:
                    n+=1
                yield d,code,p,int(not absent)
            by_day[d]=n
    conn.executemany('INSERT INTO memberDay VALUES(?,?,?,?)',generate())
    invalid=conn.execute('SELECT COUNT(*) FROM memberDay m JOIN quarter q USING(code,period) WHERE q.publishedDate>=m.date').fetchone()[0]
    if invalid:
        raise ValueError('使用未披露的数据')
    status=dict(schema='mquant-cninfo-pit-candidates.v1',status='review_required',sourceStatus=download['status'],
        recoverySha256=hashlib.sha256(recovered_bytes).hexdigest(),recoveryFile=OUT.relative_to(ROOT).as_posix(),
        sourceSecurities=len(download['sources']),rawMainReports=sum(len(s['reports']) for s in download['sources']),
        sourceSha256=hashlib.sha256(payload).hexdigest(),parserSha256=parser_hash,scriptSha256=sha256(Path(__file__)),
        mathSha256=sha256(Path(__file__).with_name('financial_indicator_math.py')),membershipSha256=sha256(membership),
        supplementalSha256=extra_hash,coverSha256=hashlib.sha256(cover_data).hexdigest(),
        supplementaryPeriods=len(supplements)-len(overrides),replacedPeriods=len(overrides),quarterRows=len(records),
        rawRequiredFieldCoverage=source_counts,mostCommonMissing=missing_sets.most_common(10),
        multipleEditions=len(groups),selectedFromCover=sum(bool(g['coverSelection']) for g in groups),
        agreeOnAllEightInputs=sum(not g['problems'] and not g['coverSelection'] for g in groups),
        disagreements=sum('conflict' in g['problems'].values() for g in groups),
        quartersWithAllIndicators=sum(all(x is not None for x in row.values()) for row in indicators.values()),
        period=['2023-01-01','2025-12-31'],tradingDays=len(days),memberDays=300*len(days),allEightAvailable=sum(by_day.values()),
        missingByIndicator=missing,minCompletePerDay=min(by_day.values()),maxCompletePerDay=max(by_day.values()),
        disclosureViolations=invalid,availability='仅在公告日之后选用当时已披露的最新报告期；缺少精确时分，未声称与聚宽同日可见性一致。',
        exclusions='待核对缺失季报、替换与更正时间、金融业适用性、金额与跨版本差异。缺项不置零；不以截面最低数量代替数据完整性。',
        joinquantEqualityVerified=False,pointInTimeFinancialsVerified=False,strategySnapshotPublished=False,backtestExecuted=False)
    conn.execute('INSERT INTO metadata VALUES (?,?)',('status',json.dumps(status,ensure_ascii=False)))
    conn.commit()
    if conn.execute('PRAGMA integrity_check').fetchone()[0]!='ok':
        raise ValueError('候选库完整性异常')
    conn.close()
    tmp.replace(db)
    status.update(database=db.relative_to(ROOT).as_posix(),sha256=sha256(db))
    atomic(AUDIT/'financial-review.json',dict(coverage=by_day,sourceIssues=raw_issues,
          gaps=[dict(code=k[0],period=k[1],missing=k[2],memberDays=n) for k,n in gaps.most_common()]))
    atomic(AUDIT/'edition-comparison.json',groups)
    atomic(AUDIT/'financial-status.json',status)
    print(json.dumps(status,ensure_ascii=False),flush=True)


if __name__=='__main__':
    build()

