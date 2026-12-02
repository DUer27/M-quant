"""核验249组更码的原始行情身份、边界和工作库，完成证券主表阶段。"""
from collections import Counter
from datetime import datetime,timezone,timedelta,date
from hashlib import sha256
from pathlib import Path
import csv,json,math
from annual_alternate_sources import ROOT,BASE,atomic
from annual_symbol_history import read,apply_verified_history,load_evidence,symbol_at,canonical_code

def fingerprint(master):
    value={'targets':master['targetCodes'],'histories':{s['code']:s['symbolHistory'] for s in master['records'] if s['code'] in set(master['targetCodes'])},'aliases':master['aliases']}
    return sha256(json.dumps(value,ensure_ascii=True,sort_keys=True,separators=(',',':')).encode()).hexdigest()

def audit_prices(master):
    stocks={s['code']:s for s in master['records']};details=[];errors=[];totals=Counter()
    for alias in master['aliases']:
        old,new=alias['oldCode'],alias['newCode'];stock=stocks[new];effective=alias['effectiveDate'];by_date={};files=[];same_alias_overlaps=0
        for provider in ('sina-none','tencent-none'):
            observed={}
            for code in (old,new):
                path=ROOT/'outputs/live-market-data/history-archive/daily'/provider/(code+'.csv')
                if not path.exists():continue
                files.append(str(path.relative_to(ROOT)).replace('\\','/'));seen=set()
                with path.open(encoding='utf-8-sig',newline='') as stream:
                    for row in csv.DictReader(stream):
                        session=row['date']
                        if session<'2021-01-01' or session>'2025-12-31':continue
                        if row.get('code')!=code or row.get('adjust')!='none' or session in seen:
                            errors.append({'code':code,'date':session,'reason':'原始文件代码、原价标记或唯一性不符'});continue
                        seen.add(session)
                        if session<stock['listed_date'] or stock.get('delisted_date') and session>=stock['delisted_date']:continue
                        values=tuple(float(row[k]) for k in ('open','high','low','close','volume','amount'))
                        if not all(math.isfinite(v) for v in values):errors.append({'code':code,'date':session,'reason':'原始量价值不是有限数'});continue
                        if session in observed:
                            if observed[session]!=values:errors.append({'oldCode':old,'newCode':new,'date':session,'source':provider,'reason':'同来源新旧代码重叠日量价冲突'})
                            else:same_alias_overlaps+=1
                        observed[session]=values
                        by_date.setdefault(session,values)
        before=sorted(d for d in by_date if d<effective);after=sorted(d for d in by_date if d>=effective)
        totals['aliasesChecked']+=1;totals['uniqueObservedSecurityDays']+=len(by_date);totals['sourceFilesRead']+=len(files);totals['matchingAliasOverlapRows']+=same_alias_overlaps
        if not files:errors.append({'oldCode':old,'newCode':new,'reason':'两种代码均无原价文件'})
        # 每个映射都验证切换前一天与生效日；这验证标识边界，不伪造节假日成交。
        previous=(date.fromisoformat(effective)-timedelta(days=1)).isoformat()
        if symbol_at(master,new,previous)!=old or symbol_at(master,old,effective)!=new:errors.append({'oldCode':old,'newCode':new,'reason':'切换日交易代码边界错误'})
        if canonical_code(master,old)!=canonical_code(master,new):errors.append({'oldCode':old,'newCode':new,'reason':'新旧代码未归同一证券主ID'})
        details.append({'oldCode':old,'canonicalCode':new,'effectiveDate':effective,'batch':alias.get('batch','issuer_notice'),'beforeObservedRows':len(before),'afterObservedRows':len(after),'lastObservedBefore':before[-1] if before else None,'firstObservedOnOrAfter':after[0] if after else None,'matchingAliasOverlapRows':same_alias_overlaps,'sourceFiles':files,'effectiveDateSource':alias.get('effectiveDateSource',alias['source'])})
    return {'counts':dict(totals),'errors':errors,'details':details}

def run():
    master=read(BASE/'security-master.json');evidence=load_evidence(BASE/'sources');master,structure=apply_verified_history(master,evidence);prices=audit_prices(master)
    if prices['errors']:
        atomic(BASE/'symbol-history-verification.json',{'status':'failed','structure':structure,'prices':prices,'canRunBacktest':False});raise ValueError('代码或行情身份核验失败：'+str(prices['errors'][:3]))
    db_path=BASE/'working/status-evidence.sqlite';database=None
    if db_path.exists():
        import sqlite3
        db=sqlite3.connect('file:'+db_path.as_posix()+'?mode=ro',uri=True)
        old_codes=[a['oldCode'] for a in master['aliases']]
        count=db.execute('SELECT COUNT(*) FROM status').fetchone()[0];symbols=db.execute('SELECT COUNT(DISTINCT code) FROM status').fetchone()[0]
        ghosts=db.execute('SELECT DISTINCT code FROM status WHERE code IN ('+','.join('?' for _ in old_codes)+')',old_codes).fetchall();db.close()
        if ghosts or symbols!=len(master['targetCodes']):raise ValueError('状态证据库存在重复身份或缺少目标主ID')
        database={'rows':count,'distinctCanonicalCodes':symbols,'oldAliasesDuplicatedAsSecurities':len(ghosts),'modified':False}
    # 既有三份正式转板终止公告排除的是目标期前的旧上市代码，不能当普通更名拼接。
    records={s['code']:s for s in master['records']};transfer_review=[]
    for item in master.get('transferCandidates',[]):
        old,new=item['oldCode'],item['newCode'];old_record=records[old]
        verified=bool(old_record.get('delisted_date') and old_record['delisted_date']<'2023-01-01' and old not in master['targetCodes'] and new in master['targetCodes'] and old_record.get('successor_code')==new and old_record.get('evidence'))
        if not verified:raise ValueError('跨市场转板旧代码排除依据不足：'+old)
        item.update(verified=True,verificationScope='old_symbol_terminated_before_2023_target',oldTerminationDate=old_record['delisted_date'],oldCodeExcludedFromTarget=True)
        transfer_review.append({'oldCode':old,'newCode':new,'oldTerminationDate':old_record['delisted_date'],'oldCodeExcludedFromTarget':True,'newCodeIncluded':True})
    verified_at=datetime.now(timezone.utc).isoformat();master['symbolHistoryVerifiedAt']=verified_at;master['symbolHistoryFingerprint']=fingerprint(master)
    report={'schema':'annual-symbol-history-verification.v1','status':'passed','verifiedAt':verified_at,'scope':{'start':'2023-01-01','end':'2025-12-31','priceAuditWarmupStart':'2021-01-01'},'targetStocks':len(master['targetCodes']),'structure':structure,'pilotDate':evidence['pilotDate'],'batchDate':evidence['batchDate'],'pilotMap':evidence['pilotMap'],'sourceReferences':{k:evidence[k] for k in ('mappingSource','pilotSource','batchSource','pilotListSource')},'prices':prices,'workingDatabase':database,'transferReview':transfer_review,'symbolHistoryFingerprint':master['symbolHistoryFingerprint'],'canRunBacktest':False,'note':'只完成身份及代码有效期核验。原始价格、状态和账户未改写；缺K线与停牌、公司行动、价格限制及全市场因子仍由后续阶段处理。'}
    atomic(BASE/'security-master.json',master);atomic(BASE/'symbol-history-verification.json',report)
    policy=read(BASE/'policy.json');policy['masterSummary'].update(unresolvedSymbolEffectiveDates=0,verifiedSymbolMappings=len(master['aliases']),symbolHistoryFingerprint=master['symbolHistoryFingerprint'])
    policy['stages'][0].update(status='completed',detail='证券主身份、上市日期和249组代码有效期已核验；北交所6组试点、242组批量切换，中航1组更码，原始行情身份衔接检查通过。',verifiedAt=verified_at)
    policy['stages'][1].update(status='in_progress',detail='主表与代码沿革已通过；继续核验历史ST、停复牌、公司行动及行情缺口。')
    atomic(BASE/'policy.json',policy)
    coverage=read(BASE/'status-coverage.json');coverage['blockers']=[b for b in coverage['blockers'] if not ('代码切换' in b and ('日期' in b or '生效' in b))];coverage['symbolHistoryAudit']={'status':'passed','verifiedAt':verified_at,'mappings':len(master['aliases']),'fingerprint':master['symbolHistoryFingerprint']};atomic(BASE/'status-coverage.json',coverage)
    print(json.dumps({'status':'passed','structure':structure,'prices':prices['counts'],'workingDatabase':database,'transferReview':transfer_review,'remainingBlockers':len(coverage['blockers'])},ensure_ascii=True),flush=True)
if __name__=='__main__':run()