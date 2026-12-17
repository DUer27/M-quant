"""先核对阶段产物身份，再定位缺项影响的证券、报告期与交易日，不发回测快照。"""
from collections import Counter,defaultdict
from datetime import datetime,timezone,timedelta
import sqlite3
import json
from cache_cninfo_statement_pages import ROOT,DATA,AUDIT,STORE,read,sha256,atomic
from build_cninfo_pit_candidates import offset
from financial_indicator_math import INDICATOR_FIELDS

def verify(item):
    if sha256(ROOT/item['file'])!=item['sha256']:
        raise ValueError('阶段产物指纹不符 '+item['file'])


def main():
    finance=read(AUDIT/'financial-status.json')
    comparison=read(AUDIT/'comparison-summary.json')
    delivery=read(AUDIT/'delivery.json')
    flow=read(AUDIT/'sina/coverage.json')
    check=read(AUDIT/'sina/verified-flow-check.json')
    original=read(AUDIT/'flow-sources/summary.json')
    if not (delivery['status']=='verified_original_inventory_only' and delivery['downloadSha256']==finance['sourceSha256']
            and finance['sha256']==comparison['candidatesSha256'] and not comparison['noncausalMemberDays']):
        raise ValueError('采集或财报预检来源不同步')
    for source in flow['artifacts']:
        verify(source)
    db=ROOT/finance['database']
    if sha256(db)!=finance['sha256']:
        raise ValueError('财报候选库指纹不符')
    c=sqlite3.connect(db.as_uri()+'?mode=ro',uri=True)
    rows={}
    for code,p,meta,*fields in c.execute('SELECT code,period,sourceJson,'+','.join(INDICATOR_FIELDS)+' FROM quarter'):
        raw=json.loads(meta)
        for src in raw['sources']:
            file=STORE/'tables'/code/(src['announcementId']+'.json')
            if src['tableSha256']!=sha256(file):
                raise ValueError('报表证据变更 '+str(file))
        rows[code,p]=(raw,tuple(k for k,v in zip(INDICATOR_FIELDS,fields) if v is None))
    by_code=defaultdict(Counter)
    rules=[]
    counts=Counter()
    exceptions={(i['code'],i['period']) for i in read(AUDIT/'comparison-review.json')}
    for code,p,complete,first,last,n in c.execute('SELECT code,period,complete,min(date),max(date),count(*) FROM memberDay GROUP BY code,period,complete'):
        rec,missing=rows[code,p]
        if rec['publishedDate']>=first or bool(complete)!= (not missing):
            raise ValueError('候选可见时点或缺项标记错误')
        # 拆分累计利润、同比，以及期初余额所依赖的报告。
        linked=[p,offset(p,1),offset(p,4)]
        if not p.endswith('Q1'):
            linked.append(offset(p,5))
        flagged=[q for q in linked if (code,q) in exceptions]
        counts['members']+=n
        by_code[code]['total']+=n
        if missing:
            counts['missing']+=n
            by_code[code]['missing']+=n
            by_code[code].update({k:n for k in missing})
        if flagged:
            counts['dependentOnComparisonFlag']+=n
            by_code[code]['dependentOnComparisonFlag']+=n
        if missing or flagged:
            rules.append(dict(code=code,period=p,firstMemberDay=first,lastMemberDay=last,memberDays=n,missingFields=missing,
                              relatedStatementsForReview=flagged,publicationDate=rec['publishedDate']))
    c.close()
    if counts['members']!=218100 or counts['missing']+finance['allEightAvailable']!=counts['members']:
        raise ValueError('成员日汇总不一致')
    priority=sorted((dict(code=code,**d) for code,d in by_code.items()),key=lambda r:(-r.get('missing',0),r['code']))
    atomic(AUDIT/'member-impact.json',dict(summary=counts,byCode=priority,byPeriod=rules,
           note='按历史成分交易日计。跨来源差异为待核项目，不代表该期必然有错。缺失、差异两组可重叠。'))
    evidence=[]
    for file in ['financial-status.json','financial-review.json','member-impact.json','delivery.json','edition-comparison.json',
                 'comparison-summary.json','comparison-review.json','sina/coverage.json','sina/window-coverage.json',
                 'sina/verified-flow-check.json','flow-sources/summary.json','test-run.log']:
        path=AUDIT/file
        evidence.append(dict(file=path.relative_to(ROOT).as_posix(),sha256=sha256(path)))
    status=dict(checkedAt=datetime.now(timezone(timedelta(hours=8))).isoformat(),scope='2023-2025',
        finance=dict(originalPDFs=delivery['filesChecked'],reportPeriods=len(rows),memberDays=counts['members'],
                     withAllEight=finance['allEightAvailable'],missingAtLeastOne=counts['missing'],
                     distinctMembers=len(by_code),affectedMembers=sum('missing' in d for d in by_code.values()),
                     allInputsVerified=finance['pointInTimeFinancialsVerified']),
        flow=dict(coverage=read(AUDIT/'sina/window-coverage.json'),decisionTime=check['decisionTime'],
                  originalUpdate=check['joinquantDocumentedUpdate'],originalSourceVerified=original['originalCoverageVerified'],
                  sourceRows=flow['rawRows'],affectedFiveDay=flow['periods']['target']['affected5']),
        publishedSnapshots=[],backtestExecuted=False,sources=evidence)
    atomic(AUDIT/'phase12.json',status)
    print(json.dumps({k:v for k,v in status.items() if k!='sources'},ensure_ascii=False))

if __name__=='__main__':
    main()
