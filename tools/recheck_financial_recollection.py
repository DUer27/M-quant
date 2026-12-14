"""复采后的财报候选增量复核。按原公告身份、日期与报表页校验。只写独立审计区。"""
from collections import Counter
import hashlib
import json
import math
import sqlite3
from pathlib import Path
from datetime import datetime, timezone, timedelta

from build_cninfo_pit_candidates import candidate, offset
from financial_indicator_math import INDICATOR_FIELDS
from parse_cninfo_consolidated import TABLES, REQUIRED, SCALES
from cache_cninfo_statement_pages import STORE, AUDIT, ROOT, atomic, sha256, read

BASE = AUDIT.parent / 'recollect-20261214'
OUTPUT = BASE/'financial'
SOURCE = STORE/'candidate-indicators.sqlite'
CROSSCHECK = BASE/'structured'/'verified.json'


def allowed_fields(rec, row, conflicts):
    refs = row['sources']
    if (len(refs)!=1 or refs[0]['pdfSha256' if 'pdfSha256' in refs[0] else 'sha256']!=rec['pdfSha256']
            or refs[0]['announcementId']!=rec['announcementId'] or row['publishedDate']!=rec['publishedDate']
            or row['period']!=rec['period']):
        raise ValueError('缺少唯一且匹配的披露原件')
    candidates = {}
    for field,cell in rec['items'].items():
        if field not in REQUIRED or field in conflicts or field in row:
            raise ValueError('非缺项或冲突项')
        if (cell.get('unit') not in SCALES or not str(cell.get('page','')).isdigit() or
                not cell.get('line') or not math.isfinite(cell['value'])):
            raise ValueError('金额单位或行证据不完整')
        if field in ('total_assets','operating_cost') and cell['value']<0:
            raise ValueError('资产或成本符号未确认')
        candidates[field] = cell['value']
    values = row | candidates
    if values.get('total_assets',float('inf')) < values.get('parent_equity',-float('inf')):
        raise ValueError('资产与权益不平衡')
    return candidates


def main():
    OUTPUT.mkdir(parents=True,exist_ok=True)
    status=read(AUDIT/'financial-status.json')
    evidence=CROSSCHECK.read_bytes()
    fetched=json.loads(evidence)
    if sha256(SOURCE)!=status['sha256']:
        raise ValueError('原候选版本已变更')
    src=sqlite3.connect(SOURCE.as_uri()+'?mode=ro',uri=True)
    target=OUTPUT/'candidates.sqlite'
    temp=target.with_suffix('.tmp')
    out=sqlite3.connect(temp)
    src.backup(out)
    src.close()
    rows={}
    original={}
    for c,p,d,text,*v in out.execute('select * from quarter'):
        rows[c,p]=json.loads(text)
        original[c,p]=dict(zip(INDICATOR_FIELDS,v,strict=True))
    applied=[]
    refused=[]
    for r in fetched['reports']:
        c,p=r['code'],r['period']
        try:
            obj=rows[c,p]
            meta=TABLES/c/(r['announcementId']+'.json')
            if sha256(meta)!=obj['sources'][0]['tableSha256']:
                raise ValueError('原表解析指纹不符')
            addition=allowed_fields(r,obj,read(meta)['conflicts'])
        except (ValueError,KeyError,FileNotFoundError) as error:
            refused.append(dict(code=c,period=p,reason=str(error)))
            continue
        if not addition:
            continue
        obj.update(addition)
        obj['recollected']={'fields':sorted(addition),'source':CROSSCHECK.relative_to(ROOT).as_posix(),
                            'announcementId':r['announcementId']}
        applied.append(dict(code=c,period=p,fields=sorted(addition)))
    fields=','.join(name+'=?' for name in INDICATOR_FIELDS)
    gained=Counter()
    per_quarter={}
    for key,obj in rows.items():
        vals=candidate(rows,key)
        for name,x in vals.items():
            prev=original[key][name]
            if prev is not None and x!=prev:
                raise ValueError('复采不应改变已有非空指标 '+str((key,name)))
            if prev is None and x is not None:
                gained[name]+=1
        per_quarter[key]=vals
        out.execute('UPDATE quarter SET sourceJson=?,'+fields+' WHERE code=? AND period=?',
            (json.dumps(obj,ensure_ascii=False,allow_nan=False),*[vals[k] for k in INDICATOR_FIELDS],*key))
    nbase=out.execute('SELECT sum(complete) FROM memberDay').fetchone()[0]
    out.execute('UPDATE memberDay SET complete=EXISTS(SELECT 1 FROM quarter q WHERE q.code=memberDay.code AND q.period=memberDay.period AND '+
                ' AND '.join('q.'+f+' IS NOT NULL' for f in INDICATOR_FIELDS)+')')
    limits=out.execute('SELECT count(*),sum(n),min(n),max(n) FROM (SELECT date,sum(complete) AS n FROM memberDay GROUP BY date)').fetchone()
    issues=out.execute('SELECT count(*) FROM memberDay m LEFT JOIN quarter q USING(code,period) WHERE q.publishedDate>=m.date OR q.publishedDate IS NULL').fetchone()[0]
    n=out.execute('SELECT count(*) FROM memberDay').fetchone()[0]
    if n!=218100 or limits[0]!=727 or issues or limits[1]<nbase:
        raise ValueError('成员日或时点检查失败')
    missing=Counter()
    codes=set()
    for code,p,days in out.execute('select code,period,count(*) from memberDay where complete=0 group by code,period'):
        codes.add(code)
        for k,v in per_quarter[code,p].items():
            if v is None:
                missing[k]+=days
    result=dict(status='recollected_candidates_only',checkedAt=datetime.now(timezone(timedelta(hours=8))).isoformat(),
                originalSha256=status['sha256'],recollectionSha256=hashlib.sha256(evidence).hexdigest(),
                scriptSha256=sha256(Path(__file__)),quarters=len(rows),sourceReports=len(fetched['reports']),
                addedReports=len(applied),newSourceFields=sum(len(x['fields']) for x in applied),
                withheldReports=len(refused),newIndicatorCells=dict(gained),memberDays=n,days=limits[0],
                completeBefore=nbase,completeAfter=limits[1],gained=limits[1]-nbase,stillMissing=n-limits[1],
                affectedSecurities=len(codes),minimumCompletePerDay=limits[2],maximumCompletePerDay=limits[3],
                missingByIndicator=dict(missing),availabilityErrors=issues,priorValuesPreserved=True,
                pointInTimeFinancialsVerified=False,officialSnapshotPublished=False,backtestExecuted=False)
    out.execute("UPDATE metadata SET value=? WHERE name='status'",(json.dumps(result,ensure_ascii=False),))
    out.commit()
    if out.execute('PRAGMA integrity_check').fetchone()[0]!='ok':
        raise ValueError('SQLite校验失败')
    out.close()
    if sha256(CROSSCHECK)!=result['recollectionSha256'] or sha256(SOURCE)!=status['sha256']:
        raise ValueError('复采证据在处理期间变化')
    temp.replace(target)
    result['file']=target.relative_to(ROOT).as_posix()
    result['sha256']=sha256(target)
    atomic(OUTPUT/'merge-evidence.json',dict(accepted=applied,withheld=refused))
    atomic(OUTPUT/'result.json',result)
    print(json.dumps(result,ensure_ascii=False))


if __name__=='__main__':
    main()

