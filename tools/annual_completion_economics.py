"""核对同一除权日的各分配期间及特别分红，避免漏记或重复计入权益。"""
import collections
import json
import re
from decimal import Decimal
from annual_completion_sources import BASE,WORK
from prepare_long_backtest import read,atomic,digest


def profile(value):
    text=re.sub(r'\s+','',str(value or ''))
    if not text.startswith('10'):
        raise ValueError('不是每10股分配口径：'+text)
    tail=text[2:]
    values={'cash':Decimal(0),'bonus':Decimal(0),'reserve':Decimal(0)}
    pattern=r'(转增|送|转|派)(\d+(?:\.\d+)?)(?:股|元)?'
    for match in re.finditer(pattern,tail):
        key={'转增':'reserve','转':'reserve','送':'bonus','派':'cash'}[match[1]]
        values[key]+=Decimal(match[2])/10
    if re.sub(pattern,'',tail):
        raise ValueError('分配文字尚未完整解析：'+text)
    return values


def audit():
    master=read(BASE/'security-master.json')
    targets=set(master['targetCodes'])
    stocks={r['code']:r for r in master['records'] if r['code'] in targets}
    aliases={r['oldCode']:r['newCode'] for r in master['aliases']}
    result={}
    errors=[]
    for name,rows in [('bulk',read(BASE/'dividends-bulk.json')['rows']),('main',read(WORK/'dividend-main.json')['rows'])]:
        groups=collections.defaultdict(list)
        seen=set()
        for row in rows:
            code=aliases.get(row['SECURITY_CODE'],row['SECURITY_CODE'])
            ex=str(row.get('EX_DIVIDEND_DATE') or '')[:10]
            if code not in stocks or not '2023-01-01'<=ex<='2025-12-31':
                continue
            stock=stocks[code]
            if ex<stock['listed_date'] or stock.get('delisted_date') and ex>=stock['delisted_date']:
                continue
            if name=='main' and row.get('ASSIGN_PROGRESS')!='实施方案':
                continue
            try:
                values=profile(row['IMPL_PLAN_PROFILE']) if name=='main' else {
                    k:Decimal(str(row.get(f) or 0))/10 for k,f in (('cash','PRETAX_BONUS_RMB'),('bonus','BONUS_RATIO'),('reserve','IT_RATIO'))}
            except ValueError as error:
                errors.append({'code':code,'date':ex,'source':name,'error':str(error)})
                continue
            identity=(code,ex,row.get('REPORT_DATE'),tuple(values.items()))
            if identity in seen:
                continue
            seen.add(identity)
            groups[(code,ex)].append({'values':{k:str(v) for k,v in values.items()},'reportDate':row.get('REPORT_DATE'),
                'recordDate':str(row.get('EQUITY_RECORD_DATE') or '')[:10],
                'payDate':str(row.get('PAY_CASH_DATE') or '')[:10],'profile':row['IMPL_PLAN_PROFILE'],
                'noticeDate':str(row.get('NOTICE_DATE') or '')[:10],'infoCode':row.get('INFO_CODE')})
        result[name]=groups
    differences=[]
    for key in sorted(set(result['bulk'])|set(result['main'])):
        totals={name:{k:sum((Decimal(r['values'][k]) for r in result[name].get(key,[])),Decimal(0)) for k in ('cash','bonus','reserve')} for name in result}
        if any(abs(totals['bulk'][k]-totals['main'][k])>Decimal('.00000001') for k in totals['bulk']):
            differences.append({'code':key[0],'date':key[1],'bulk':result['bulk'].get(key,[]),'main':result['main'].get(key,[]),
                'totals':{n:{k:str(v) for k,v in t.items()} for n,t in totals.items()}})
    report={'schema':'annual-distribution-economic-crosscheck.v1','errors':errors,'differences':differences,
        'counts':{'bulkEvents':len(result['bulk']),'mainEvents':len(result['main']),'differences':len(differences),'parseErrors':len(errors)},
        'canRunBacktest':False}
    atomic(WORK/'economic-crosscheck.json',report)
    print(json.dumps({'counts':report['counts'],'errors':errors[:5],'differences':differences[:8]},ensure_ascii=True),flush=True)
    return report


def canonical_events(master,payments,bulk):
    """逐日经济权益只保留一个事件；不同期间和特别分红须先核对再相加。"""
    targets=set(master['targetCodes'])
    stocks={r['code']:r for r in master['records'] if r['code'] in targets}
    aliases={r['oldCode']:r['newCode'] for r in master['aliases']}
    grouped={name:collections.defaultdict(list) for name in ('main','bulk')}
    for name,rows in [('main',payments['rows']),('bulk',bulk['rows'])]:
        for raw in rows:
            code=aliases.get(raw['SECURITY_CODE'],raw['SECURITY_CODE'])
            ex=str(raw.get('EX_DIVIDEND_DATE') or '')[:10]
            if code not in stocks or not '2023-01-01'<=ex<='2025-12-31':
                continue
            stock=stocks[code]
            if ex<stock['listed_date'] or stock.get('delisted_date') and ex>=stock['delisted_date']:
                continue
            if name=='main' and raw.get('ASSIGN_PROGRESS')!='实施方案':
                continue
            grouped[name][(code,ex)].append(raw)
    output,protected,corrections=[],[],[]
    overrides={(r['code'],r['date']):r for r in read(WORK/'shareholder-cash-overrides.json',{}).get('records',[])}
    confirmations={(r['code'],r['date']):r for r in read(WORK/'economic-issuer-confirmations.json',{}).get('records',[])}
    tolerance=Decimal('.00000001')
    for code,ex in sorted(set(grouped['main'])|set(grouped['bulk'])):
        main=grouped['main'].get((code,ex),[])
        raw_bulk=grouped['bulk'].get((code,ex),[])
        if any('重整' in str(r.get('REPORT_DATE','')) for r in main):
            protected.append({'code':code,'date':ex,'recordDate':str(main[0].get('EQUITY_RECORD_DATE') or '')[:10],
                'source':'eastmoney.RPT_F10_DIVIDEND_MAIN','sourceRecords':main,
                'reason':'发行人重整计划的定向转增或权益安排尚未逐户建模，不能按全体流通股东普通送转入账'})
            continue
        components,seen,issues=[],set(),[]
        for row in main:
            try:
                values=profile(row['IMPL_PLAN_PROFILE'])
            except ValueError as error:
                issues.append(str(error))
                continue
            identity=(row.get('REPORT_DATE'),tuple(values.items()))
            if identity not in seen:
                seen.add(identity)
                components.append((row,values))
        main_total={k:sum((v[k] for _,v in components),Decimal(0)) for k in ('cash','bonus','reserve')}
        bulk_values=[]
        seen_bulk=set()
        for row in raw_bulk:
            values={k:Decimal(str(row.get(f) or 0))/10 for k,f in (('cash','PRETAX_BONUS_RMB'),('bonus','BONUS_RATIO'),('reserve','IT_RATIO'))}
            key=(row.get('REPORT_DATE'),tuple(values.items()))
            if key not in seen_bulk:
                seen_bulk.add(key)
                bulk_values.append(values)
        bulk_total={k:sum((v[k] for v in bulk_values),Decimal(0)) for k in main_total}
        total=main_total if components and not issues else bulk_total
        override=overrides.get((code,ex))
        if override:
            if (override.get('shareholderClass')!='public_market_small_shareholder'
                    or override['sourceSha256']!=digest(WORK/override['pdfFile'])
                    or override['proof'] not in ''.join((WORK/override['textFile']).read_text(encoding='utf-8').split())):
                raise ValueError(code+'差异化分红的原公告证据或股东类型不符')
            total={**total,'cash':Decimal(override['cashPerShare'])}
            issues=[s for s in issues if not s.startswith('分配文字尚未完整解析：')]
        different=not raw_bulk or any(abs(total[k]-bulk_total[k])>tolerance for k in total)
        official=read(WORK/'cninfo-dividends'/(code+'.json'),{})
        official_rows={json.dumps(r,sort_keys=True):r for r in official.get('rows',[])
            if str(r.get('F020D') or '')[:10]==ex and str(r.get('F018D') or '')[:10] in {str(v.get('EQUITY_RECORD_DATE') or '')[:10] for v in main or raw_bulk}}
        official_total={k:sum((Decimal(str(r.get(f) or 0))/10 for r in official_rows.values()),Decimal(0))
            for k,f in (('cash','F012N'),('bonus','F010N'),('reserve','F011N'))}
        crosschecked=bool(official_rows) and all(abs(total[k]-official_total[k])<=tolerance for k in total)
        if override:
            crosschecked=True
        confirmed=confirmations.get((code,ex))
        if confirmed:
            if (confirmed['sourceSha256']!=digest(WORK/confirmed['pdfFile']) or
                    confirmed['proof'] not in ''.join((WORK/confirmed['textFile']).read_text(encoding='utf-8').split())):
                raise ValueError(code+'发行人现金及股份权益原公告证据不匹配')
            expected={'cash':Decimal(confirmed['cashPerShare']),'bonus':Decimal(confirmed['bonusPerShare']),'reserve':Decimal(confirmed['reservePerShare'])}
            if any(abs(total[k]-expected[k])>tolerance for k in total):
                raise ValueError(code+'规范化经济权益与发行人明确每股金额不一致')
            crosschecked=True
        issuer=read(WORK/'listing-notices'/(code+'-'+ex+'.json'),{})
        issuer_cash_confirmed=any(c.get('identityAndDatesMatched') and (c.get('economicEvidence') or {}).get('matchesExpected')
            and abs(Decimal(str(c['economicEvidence']['expectedCashPerShare']))-total['cash'])<=tolerance for c in issuer.get('candidates',[]))
        if total['bonus']==0 and total['reserve']==0 and issuer_cash_confirmed:
            crosschecked=True
        if different and not crosschecked:
            issues.append('新增或合并经济权益尚未获得独立巨潮结构化来源一致确认')
        if not main:
            issues.append('实施方案日期来源缺少同一事件')
        records=main or raw_bulk
        record_dates={str(r.get('EQUITY_RECORD_DATE') or '')[:10] for r in records}
        if len(record_dates)!=1:
            issues.append('同一除权日的登记日期不一致')
        normalized=dict(raw_bulk[0] if raw_bulk else main[0])
        normalized.update(SECURITY_CODE=code,EX_DIVIDEND_DATE=ex,
            EQUITY_RECORD_DATE=sorted(record_dates)[0],PRETAX_BONUS_RMB=str(total['cash']*10),
            BONUS_RATIO=str(total['bonus']*10),IT_RATIO=str(total['reserve']*10),
            BONUS_IT_RATIO=str((total['bonus']+total['reserve'])*10),
            IMPL_PLAN_PROFILE=' + '.join(r['IMPL_PLAN_PROFILE'] for r,_ in components) if components else normalized['IMPL_PLAN_PROFILE'],
            sourceNormalizationIssues=issues,
            normalizedEconomicEvidence={'mainProfiles':[{'reportDate':r.get('REPORT_DATE'),'profile':r['IMPL_PLAN_PROFILE'],
                'infoCode':r.get('INFO_CODE')} for r,_ in components],
                'bulkComponents':len(bulk_values),'mainComponents':len(components),'cninfoCrosschecked':crosschecked,
                'cninfoSha256':official.get('sourceSha256') if official_rows else None,
                'issuerCashConfirmed':issuer_cash_confirmed,'shareholderCashOverride':override,'issuerEconomicConfirmation':confirmed})
        if different or len(raw_bulk)>1:
            corrections.append({'code':code,'date':ex,'bulk':{k:str(v) for k,v in bulk_total.items()},
                'normalized':{k:str(v) for k,v in total.items()},'cninfoConfirmed':crosschecked,'issues':issues})
        output.append(normalized)
    return output,protected,corrections


if __name__=='__main__':
    audit()
