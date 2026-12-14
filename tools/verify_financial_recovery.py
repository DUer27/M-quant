"""对照上一轮财报数据库，逐日比较历史成员、数值、公告可见日期，并标记待核来源。"""
import sqlite3
import json
from collections import Counter,defaultdict

from cache_cninfo_statement_pages import ROOT, STORE, AUDIT, read, sha256, atomic
from build_cninfo_pit_candidates import offset
from financial_indicator_math import INDICATOR_FIELDS
from cninfo_finance_layout import FINANCIAL
from recover_cninfo_financials import OUT, REVIEW, versions


def check():
    base=REVIEW/'initial'
    old_db=base/'baseline.sqlite'
    now_db=STORE/'candidate-indicators.sqlite'
    current=read(AUDIT/'financial-status.json')
    initial=read(base/'financial-status.json')
    recovery=read(OUT)
    if (sha256(old_db)!=initial['sha256'] or sha256(now_db)!=current['sha256']
            or sha256(OUT)!=current['recoverySha256'] or versions()!=recovery['versions']):
        raise ValueError('财务库或证据指纹变化')
    prev=sqlite3.connect(old_db.as_uri()+'?mode=ro',uri=True)
    now=sqlite3.connect(now_db.as_uri()+'?mode=ro',uri=True)
    earlier={(c,p):(json.loads(meta),values) for c,p,d,meta,*values in prev.execute('SELECT * FROM quarter')}
    added=Counter()
    method_counts=Counter()
    evidence=defaultdict(set)
    info={}
    for c,p,d,meta,*values in now.execute('SELECT * FROM quarter'):
        key=(c,p)
        raw=json.loads(meta)
        info[key]=raw
        first,before=earlier[key]
        if first['publishedDate']!=d or raw['publishedDate']!=d:
            raise ValueError('公告日期改变')
        for k,v in first.items():
            if k!='sources' and raw[k]!=v:
                raise ValueError('原件已有项目被覆盖 '+str(key))
        for k,v,n in zip(INDICATOR_FIELDS,before,values):
            if v is not None and v!=n:
                raise ValueError('已有指标发生变化 '+str(key))
            if v is None and n is not None:
                added[k]+=1
        for src in raw['sources']:
            ref=recovery['records'].get(c+'-'+src['announcementId'])
            if not ref:
                continue
            for field,detail in ref['items'].items():
                if field in raw and field not in first:
                    if detail['value']!=raw[field]:
                        raise ValueError('补取证据值冲突')
                    method_counts[detail['recoveryMethod']]+=1
                    if detail['recoveryMethod']=='sole_income_crosschecked':
                        evidence[key].add('derived_total')
            if any(v['reason']=='financial_statement_not_separately_presented' for v in ref['notShown'].values()):
                evidence[key].add('not_separately_reported')
    if len(earlier)!=len(info):
        raise ValueError('报告期数量改变')
    counts=Counter()
    details=defaultdict(Counter)
    for c,p in info:
        direct=[(c,offset(p,n)) for n in (0,4)] if p.endswith('Q1') else [(c,offset(p,n)) for n in (0,1,4,5)]
        if any('derived_total' in evidence[k] for k in direct):
            evidence[c,p].add('candidate_aggregate_dependency')
    old=prev.execute('SELECT date,code,period,complete FROM memberDay ORDER BY date,code')
    new=now.execute('SELECT date,code,period,complete FROM memberDay ORDER BY date,code')
    for v,w in zip(old,new,strict=True):
        day,c,p,ready=w
        if v[:3]!=w[:3] or v[3]>ready or info[c,p]['publishedDate']>=day:
            raise ValueError('日期、证券、报告期或可见性回退')
        category='new' if ready>v[3] else ('preserved' if ready else 'incomplete')
        counts[category]+=1
        details[c][category]+=1
        if ready and 'candidate_aggregate_dependency' in evidence[c,p]:
            counts['fullWithDerivedTotal']+=1
        if not ready:
            counts['financialIndustry' if c in FINANCIAL else 'otherIndustry']+=1
            if 'not_separately_reported' in evidence[c,p]:
                counts['currentReportSeparateLineAbsent']+=1
    if counts['new']+counts['preserved']+counts['incomplete']!=218100:
        raise ValueError('交易日覆盖异常')
    prev.close()
    now.close()
    review=sorted((dict(code=c,**data) for c,data in details.items()),key=lambda r:-r.get('incomplete',0))
    atomic(REVIEW/'by-security.json',review)
    report=dict(before=initial['allEightAvailable'],after=current['allEightAvailable'],memberDays=counts,
                initialSha256=initial['sha256'],currentSha256=current['sha256'],newQuarterIndicators=added,
                verifiedNoPriorValueChanged=True,priorMemberSelectionsUnchanged=True,methodsByDocument=method_counts,
                conditions='财务行业是人工核对的证券集合。未单列证据只针对当期正式利润表，不能推断聚宽如何返回空值。推导的总收入仅作候选。',
                comparisonFlags=len(read(AUDIT/'comparison-review.json')),snapshotPublished=False,backtestExecuted=False)
    atomic(REVIEW/'coverage-change.json',report)
    print(json.dumps(report,ensure_ascii=False))


if __name__=='__main__':
    check()

