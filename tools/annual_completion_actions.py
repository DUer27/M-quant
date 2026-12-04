"""将批量分红、派息日和明确红股上市日按历史证券身份匹配；缺口逐项输出。"""
import argparse
import collections
import json
import re
from datetime import date, datetime, timezone
from decimal import Decimal

from annual_completion_sources import BASE, WORK
from annual_completion_economics import canonical_events
from prepare_long_backtest import atomic, read,digest


def iso(value):
    text=str(value or '')[:10]
    if not re.fullmatch(r'\d{4}-\d{2}-\d{2}',text):
        return None
    date.fromisoformat(text)
    return text


def per_share(value):
    result=Decimal(str(value or 0))/10
    if not result.is_finite() or result<0:
        raise ValueError('分红送转数值无效')
    return str(result.normalize())


def field(row, phrase):
    return next((value for key,value in row.items() if phrase in key),None)


def audit():
    master=read(BASE/'security-master.json')
    targets=set(master['targetCodes'])
    stocks={r['code']:r for r in master['records'] if r['code'] in targets}
    aliases={a['oldCode']:a['newCode'] for a in master['aliases']}
    payments=read(WORK/'dividend-main.json')
    if not payments or not payments.get('completePagination'):
        raise ValueError('先完成派息日批量来源')
    pay_map=collections.defaultdict(list)
    for row in payments['rows']:
        code=aliases.get(row['SECURITY_CODE'],row['SECURITY_CODE'])
        ex=iso(row.get('EX_DIVIDEND_DATE'))
        if code in targets and ex:
            pay_map[(code,ex)].append(row)
    bulk=read(BASE/'dividends-bulk.json')
    if not bulk.get('completePagination'):
        raise ValueError('批量分红原始来源缺页')
    actions=collections.defaultdict(list)
    issues,seen,duplicates,counts=[],{},0,collections.Counter()
    credit_crosschecks,credit_conflicts=[],[]
    listing_overrides={(r['code'],r['date']):r for r in read(WORK/'verified-listing-overrides.json',{}).get('records',[])}
    canonical,protected,corrections=canonical_events(master,payments,bulk)
    for raw in canonical:
        code=aliases.get(raw['SECURITY_CODE'],raw['SECURITY_CODE'])
        ex=iso(raw.get('EX_DIVIDEND_DATE'))
        if code not in stocks or not ex or not '2023-01-01'<=ex<='2025-12-31':
            continue
        stock=stocks[code]
        if ex<stock['listed_date'] or stock.get('delisted_date') and ex>=stock['delisted_date']:
            continue
        record=iso(raw.get('EQUITY_RECORD_DATE'))
        cash=per_share(raw.get('PRETAX_BONUS_RMB'))
        bonus=per_share(raw.get('BONUS_RATIO'))
        reserve=per_share(raw.get('IT_RATIO'))
        total_bonus=Decimal(bonus)+Decimal(reserve)
        local=list(raw.get('sourceNormalizationIssues',[]))
        if abs(total_bonus-Decimal(per_share(raw.get('BONUS_IT_RATIO'))))>Decimal('.00000001'):
            local.append('送转合计与分项不符')
        if not record or record>=ex:
            local.append('股权登记日期缺失或顺序无效')
        candidates=[r for r in pay_map[(code,ex)] if iso(r.get('EQUITY_RECORD_DATE'))==record]
        pay_dates={iso(r.get('PAY_CASH_DATE')) for r in candidates if iso(r.get('PAY_CASH_DATE'))}
        pay=next(iter(pay_dates)) if len(pay_dates)==1 else None
        if Decimal(cash)>0 and (not pay or pay<ex):
            local.append('派息日缺失或冲突')
        listing=None
        credit_date=None
        credit_evidence=None
        listing_source=read(WORK/'bonus-listings'/(code+'.json'))
        if total_bonus>0:
            if listing_source:
                matches=[r for r in listing_source['rows'] if iso(field(r,'除权除息'))==ex and iso(field(r,'股权登记'))==record]
                dates={iso(field(r,'红股上市')) for r in matches if iso(field(r,'红股上市'))}
                listing=next(iter(dates)) if len(dates)==1 else None
                for row in matches:
                    try:
                        declared=Decimal(str(field(row,'送股') or 0))+Decimal(str(field(row,'转增') or 0))
                        if abs(declared/10-total_bonus)>Decimal('.00001'):
                            local.append('新浪送转数值与批量来源不一致')
                    except Exception:
                        local.append('新浪送转数值无法解释')
            issuer=read(WORK/'listing-notices'/(code+'-'+ex+'.json'))
            if issuer and issuer.get('status')=='passed' and issuer.get('parserVersion') in (2,3):
                if listing and listing!=issuer['listingDate']:
                    local.append('上市日期来源冲突')
                else:
                    listing=issuer['listingDate']
            official=read(WORK/'cninfo-dividends'/(code+'.json'))
            if official and official.get('complete'):
                matches=[r for r in official['rows'] if iso(r.get('F020D'))==ex and iso(r.get('F018D'))==record]
                matches=list({json.dumps(r,sort_keys=True):r for r in matches}.values())
                declared_bonus=sum((Decimal(str(r.get('F010N') or 0))+Decimal(str(r.get('F011N') or 0)) for r in matches),Decimal(0))
                declared_cash=sum((Decimal(str(r.get('F012N') or 0)) for r in matches),Decimal(0))
                valid=matches if abs(declared_bonus/10-total_bonus)<=Decimal('.00001') and abs(declared_cash/10-Decimal(cash))<=Decimal('.00001') else []
                if matches and not valid:
                    local.append('巨潮分红送转合计权益与规范化实施方案不一致')
                dates={iso(r.get('F025D')) for r in valid if iso(r.get('F025D'))}
                credit_date=next(iter(dates)) if len(dates)==1 else None
                if credit_date and credit_date>=ex:
                    credit_evidence={'source':official['source'],'sha256':official['sourceSha256'],'field':'F025D',
                        'sourceFieldLabel':'股份到账日','shareClass':'A','unrestrictedBonusForTradableHoldings':True}
                    if listing:
                        check={'code':code,'date':ex,'exchange':stock['exchange'],'explicitListingDate':listing,'cninfoF025D':credit_date}
                        if listing!=credit_date:
                            credit_conflicts.append(check)
                            local.append('巨潮到账日期与明确红股上市日期冲突')
                        else:
                            credit_crosschecks.append(check)
                    else:
                        listing=credit_date
            if not listing or listing<ex:
                derived=listing_overrides.get((code,ex))
                if (derived and derived['recordDate']==record and derived['issuerSourceSha256']==digest(WORK/derived['issuerPdfFile'])):
                    listing=derived['listingDate']
                else:
                    local.append('红股上市日缺失或冲突')
        signature=(record,cash,bonus,reserve)
        identity=(code,ex)
        if identity in seen:
            if seen[identity]!=signature:
                local.append('同一证券除权日存在不同经济权益')
            else:
                duplicates+=1
                continue
        seen[identity]=signature
        value={'code':stock['exchange']+'.'+code,'dividOperateDate':ex,'dividRegistDate':record,
            'dividPayDate':pay if Decimal(cash)>0 else None,'dividStockMarketDate':listing if total_bonus>0 else None,
            'dividCashPsBeforeTax':cash,'dividStocksPs':bonus,'dividReserveToStockPs':reserve,
            'dividCashStock':raw.get('IMPL_PLAN_PROFILE',''),'source':'eastmoney.RPT_SHAREBONUS_DET + RPT_F10_DIVIDEND_MAIN + sina.sharebonus',
            'sourcePublishedDate':iso(raw.get('NOTICE_DATE')),
            'sourceEvidence':{'bulkCode':raw['SECURITY_CODE'],'paymentInfoCodes':sorted({str(r.get('INFO_CODE')) for r in candidates}),
                'listingSha256':listing_source.get('sourceSha256') if listing_source and total_bonus else None,
                'cninfoShareCreditDate':credit_date,'cninfoShareCreditEvidence':credit_evidence,
                'economicNormalization':raw.get('normalizedEconomicEvidence'),
                'listingRuleDerivation':listing_overrides.get((code,ex)) if total_bonus>0 else None,
                'issuerListingEvidence':issuer if total_bonus>0 and issuer and issuer.get('status')=='passed' and issuer.get('parserVersion') in (2,3) else None}}
        if local:
            issues.append({'code':code,'exDate':ex,'issues':sorted(set(local)),'profile':value['dividCashStock']})
            value['unresolved']=sorted(set(local))
        counts.update(events=1,cashEvents=int(Decimal(cash)>0),bonusEvents=int(total_bonus>0),
            cashDateResolved=int(Decimal(cash)>0 and pay is not None),listingDateResolved=int(total_bonus>0 and listing is not None))
        actions[code].append(value)
    for row in protected:
        code=row['code']
        actions[code].append({'code':stocks[code]['exchange']+'.'+code,'dividOperateDate':row['date'],
            'dividRegistDate':row['recordDate'],'dividPayDate':None,'dividStockMarketDate':None,
            'dividCashPsBeforeTax':'0','dividStocksPs':'0','dividReserveToStockPs':'0',
            'dividCashStock':'重整计划特殊权益安排','unsupportedReason':row['reason'],'sourceEvidence':row,
            'source':row['source']})
    report={'schema':'annual-corporate-action-assembly.v2','status':'passed' if not issues else 'partial',
        'updatedAt':datetime.now(timezone.utc).isoformat(),'requestedRange':{'start':'2023-01-01','end':'2025-12-31'},
        'targetStocks':len(stocks),'counts':dict(counts),'duplicatesRemoved':duplicates,'unresolvedEvents':len(issues),
        'issues':issues,'actions':dict(actions),'creditDateCrossChecks':credit_crosschecks,
        'creditDateConflicts':credit_conflicts,'economicCorrections':corrections,
        'protectedUnmodeledEvents':protected,'canRunBacktest':False}
    atomic(WORK/'corporate-actions.json',report)
    print(json.dumps({k:v for k,v in report.items() if k not in ('actions','issues','creditDateCrossChecks','economicCorrections','protectedUnmodeledEvents')},ensure_ascii=True),flush=True)
    return report


if __name__=='__main__':
    audit()
