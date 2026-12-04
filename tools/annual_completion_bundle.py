"""将验收后的全A真实来源装配为年度标准输入；审计未通过不发布bundle。"""
import argparse
import bisect
import collections
import json
import math
import os
import sqlite3
import uuid
from contextlib import ExitStack
from datetime import date,datetime,timedelta,timezone
from pathlib import Path

from annual_completion_sources import ROOT,BASE,WORK
from annual_completion_market_rules import tick,delisting_phases,execution_limits,limit_violations
from prepare_long_backtest import read,atomic,digest


def bse_halts(master):
    aliases={r['oldCode']:r['newCode'] for r in master['aliases']}
    groups=collections.defaultdict(dict)
    for batch in read(BASE/'bse-events.json'):
        if batch.get('error'):
            raise ValueError('北交所交易提示存在未完成批次')
        for row in batch.get('records',[]):
            if row.get('productType')=='10' and row.get('xxzqjb')=='T' and row.get('typecode') in ('0600','0700'):
                code=aliases.get(row['companycode'],row['companycode'])
                groups[code][(row['publishdate'],row['typecode'])]=row
    output=collections.defaultdict(list)
    for code,values in groups.items():
        start=None
        for (day,kind),row in sorted(values.items()):
            if kind=='0600':
                if start is None:
                    start=(day,row)
            elif start:
                output[code].append({'start':start[0],'end':(date.fromisoformat(day)-timedelta(days=1)).isoformat(),
                    'source':'bse.official_tradingtips','startEvent':start[1],'resumeEvent':row})
                start=None
        if start:
            output[code].append({'start':start[0],'end':'2025-12-31','source':'bse.official_tradingtips','startEvent':start[1]})
    return output


def open_readonly(path):
    db=sqlite3.connect(path.resolve().as_uri()+'?mode=ro',uri=True)
    db.row_factory=sqlite3.Row
    return db


def assembly(build=False,limit=None):
    master=read(BASE/'security-master.json')
    if not all(master.get(k) is True for k in ('complete','identityComplete','symbolEffectiveDatesComplete')):
        raise ValueError('完整证券主表与代码沿革尚未通过')
    for filename in ('st-acceptance.json','trading-status-acceptance.json'):
        if read(BASE/filename,{}).get('status')!='passed':
            raise ValueError(filename+'尚未通过')
    targets=set(master['targetCodes'])
    ipo_prices=ipo_lookup()
    prewarm_anchors=read(WORK/'prewarm-price-anchors.json',{})
    stocks=sorted((r for r in master['records'] if r['code'] in targets),key=lambda r:r['code'])
    full_calendar=read(ROOT/'outputs/live-market-data/history-backfill/calendar.json')['dates']
    first=bisect.bisect_left(full_calendar,'2023-01-01')
    calendar=[d for d in full_calendar[first-250:] if d<='2025-12-31']
    base_date=full_calendar[first-1]
    if len([d for d in calendar if d<'2023-01-01'])!=250 or base_date!='2022-12-30':
        raise ValueError('完整250日预热日历或基准日不符')
    actions=read(WORK/'corporate-actions.json')
    adjustment_missing=[s['code'] for s in stocks if not read(WORK/'adjustments'/(s['code']+'.json'),{}).get('verified')]
    if build and (limit or adjustment_missing or actions.get('status')!='passed'):
        raise ValueError('正式装配必须完整5596只复权及公司行动验收通过，禁止发布部分输入')
    prices=open_readonly(WORK/'prices.sqlite')
    status=open_readonly(BASE/'working/status-evidence.sqlite')
    halts=read(WORK/'halt-intervals.json')['intervals']
    for code,values in bse_halts(master).items():
        halts.setdefault(code,[]).extend(values)
    for row in read(WORK/'warmup-halt-evidence.json',{}).get('intervals',[]):
        halts.setdefault(row['code'],[]).append(row)
    phases=delisting_phases(status,calendar)
    counts=collections.Counter()
    issues=[]
    limit_errors=[]
    bundle=ROOT/'outputs/long-backtest/bundle'
    folder=WORK/('bundle-building-'+uuid.uuid4().hex) if build else None
    filenames=('calendar','securities','bars','memberships','actions','benchmark')
    streams={}
    if build:
        folder.mkdir()
        streams={name:(folder/(name+'.jsonl')).open('w',encoding='utf-8',newline='\n',buffering=1024*1024) for name in filenames}
    def emit(name,row):
        if build:
            streams[name].write(json.dumps(row,ensure_ascii=False,separators=(',',':'),allow_nan=False)+'\n')
    def problem(code,day,reason,**details):
        counts['unresolvedRows']+=1
        issues.append({'code':code,'date':day,'reason':reason,**details})
    try:
        for d in calendar:
            emit('calendar',{'date':d})
        for index,stock in enumerate(stocks[:limit] if limit else stocks):
            code=stock['code']
            adjustment=read(WORK/'adjustments'/(code+'.json'))
            if not adjustment or not adjustment.get('verified'):
                counts['adjustmentPendingStocks']+=1
                continue
            events=sorted(adjustment['rows'],key=lambda r:r['dividOperateDate'])
            event_dates=[r['dividOperateDate'] for r in events]
            def factor(day):
                pos=bisect.bisect_right(event_dates,day)-1
                return float(events[pos]['backAdjustFactor']) if pos>=0 else 1.
            emit('securities',{'code':code,'name':stock['name'],'exchange':stock['exchange'],
                'ipo_date':stock['listed_date'],'out_date':stock.get('delisted_date'),
                'source':'pipeline/security-master.json'})
            for event in events:
                emit('actions',{'code':code,'payload':{'kind':'adjustment','row':event}})
            for event in actions['actions'].get(code,[]):
                emit('actions',{'code':code,'payload':{'kind':'dividend','row':event}})
            observed={r['date']:dict(r) for r in prices.execute('SELECT * FROM prices WHERE code=? ORDER BY date',(code,))}
            states={r['date']:dict(r) for r in status.execute('SELECT * FROM status WHERE code=? ORDER BY date',(code,))}
            before=[r for d,r in observed.items() if d<calendar[0] and r['volume']>0]
            previous=before[-1] if before else None
            if previous is None:
                anchor=prewarm_anchors.get(code)
                if anchor and anchor['date']<calendar[0] and anchor['code']==code and anchor['sourceSha256']==digest(ROOT/anchor['sourceFile']):
                    previous=anchor
            previous_day=previous['date'] if previous else None
            ipo_pos=bisect.bisect_left(full_calendar,stock['listed_date'])
            days=[d for d in calendar if stock['listed_date']<=d and (not stock.get('delisted_date') or d<stock['delisted_date'])]
            for day in days:
                strict=day>=base_date
                raw=observed.get(day)
                state=states.get(day)
                halt=next((h for h in halts.get(code,[]) if h['start']<=day<=h['end']),None)
                if strict:
                    if state is None or state['trade_status'] not in ('0','1') or state['is_st'] not in ('0','1'):
                        problem(code,day,'运行期逐日状态缺失')
                        continue
                    trade=state['trade_status']
                    is_st=state['is_st']
                    trade_source=state['trade_source']
                else:
                    if raw and raw['volume']>0 and raw['amount']>0:
                        trade='1'
                        trade_source='observed_positive_volume_bar'
                        if halt:
                            problem(code,day,'预热真实成交与官方停牌冲突',halt=halt)
                    elif halt:
                        trade='0'
                        trade_source=halt['source']
                    else:
                        problem(code,day,'预热缺行尚无实际成交或官方停牌证据')
                        continue
                    is_st=None
                current_factor=factor(day)
                reference=tick(previous['close']*factor(previous_day)/current_factor) if previous else None
                if reference is None and strict:
                    # 实际运行期首日IPO必须取真实发行价或明确交易参考价，不以开盘价猜测。
                    ipo=ipo_prices.get(code)
                    if ipo and str(ipo.get('LISTING_DATE'))[:10]==day:
                        reference=float(ipo['ISSUE_PRICE'])
                    else:
                        problem(code,day,'IPO前收盘参考价缺失')
                        continue
                listed=bisect.bisect_left(full_calendar,day)-ipo_pos+1
                if trade=='1':
                    if not raw or raw['volume']<=0 or raw['amount']<=0:
                        problem(code,day,'交易日缺少真实成交量价')
                        continue
                    bar={k:raw[k] for k in ('open','high','low','close','volume','amount')}
                    bar.update(source=raw['source'],sourceCode=raw['source_code'])
                    if strict and state['has_observed_bar']!=1:
                        problem(code,day,'已裁定拒绝的来源K线不可进入成交数据')
                        continue
                    counts['observedBars']+=1
                else:
                    if previous is None or reference is None:
                        problem(code,day,'停牌估值没有历史真实收盘价')
                        continue
                    bar={k:reference for k in ('open','high','low','close')}
                    bar.update(volume=0.,amount=0.,source='official_halt_valuation_from_previous_observed_close',valuationOnly=True)
                    counts['suspensionValuations']+=1
                bar.update(code=code,date=day,preclose=reference,adjustflag='3',tradestatus=trade,isST=is_st,
                    listedSessions=listed,tradeStatusSource=trade_source)
                if strict and day>'2022-12-30' and trade=='1':
                    rule=execution_limits(stock,day,is_st,listed,reference,phases.get(code))
                    # 公共证据在meta和规则报告中保存；逐日仅携带可追溯引用，减少数百万行冗余。
                    rule['ruleEvidence']='pipeline/completion/market-rule-evidence.json#'+rule['limitRule']
                    bar.update(rule)
                    invalid=limit_violations(bar)
                    if invalid:
                        counts['priceLimitViolationRows']+=1
                        limit_errors.append({'code':code,'date':day,'fields':invalid,'bar':bar,
                            'previousRawClose':previous['close'] if previous else None,'previousDate':previous_day,
                            'previousFactor':factor(previous_day) if previous_day else None,'currentFactor':current_factor})
                if strict:
                    emit('memberships',{'date':day,'code':code,'available_at':day+'T09:00:00+08:00','source':'pipeline/security-master.json'})
                    counts['membershipRows']+=1
                emit('bars',{'date':day,'code':code,'payload':bar})
                counts['barRows']+=1
                # 停牌估值可以滚动，但成交量始终为0，且每次仅使用当日已生效因子。
                previous={**bar,'close':bar['close']}
                previous_day=day
            counts['processedStocks']+=1
            if (index+1)%250==0 or index+1==len(stocks):
                progress={'phase':'standard_bundle_assembly' if build else 'standard_bundle_input_audit',
                    'processed':index+1,'total':len(stocks),'counts':dict(counts),'updatedAt':datetime.now(timezone.utc).isoformat()}
                atomic(WORK/'bundle-progress.json',progress)
                print(json.dumps(progress,ensure_ascii=True),flush=True)
        benchmark=read(BASE/'benchmark-verification.json')
        if benchmark.get('status')!='passed':
            raise ValueError('基准核验未通过')
        for line in (BASE/'benchmark/benchmark.jsonl').read_text(encoding='utf-8').splitlines():
            emit('benchmark',json.loads(line))
        all_complete=not limit and not adjustment_missing and not issues and not limit_errors and actions.get('status')=='passed'
        report={'schema':'annual-standard-bundle-audit.v1','status':'passed' if all_complete else 'partial',
            'checkedAt':datetime.now(timezone.utc).isoformat(),'targetStocks':len(stocks),
            'warmupStart':calendar[0],'firstDate':'2023-01-03','lastDate':'2025-12-31',
            'counts':dict(counts),'adjustmentMissing':adjustment_missing,'issues':issues,'priceLimitViolations':limit_errors,
            'delistingPhases':phases,'ordinaryCorporateActionUnresolved':actions['unresolvedEvents'],'canRunBacktest':False}
        atomic(WORK/'bundle-input-audit.json',report)
        if build:
            if not all_complete:
                raise ValueError('完整输入审计尚未通过，保留building目录与异常报告，不发布bundle')
            evidence={
                'historicalMembership':{'verified':True,'source':'pipeline/security-master.json','membership':'point_in_time'},
                'delistedCoverage':{'verified':True,'source':'pipeline/security-master.json','exitPolicy':'block_if_held_without_verified_exit'},
                'symbolHistory':{'verified':True,'source':'pipeline/security-master.json','fingerprint':master['symbolHistoryFingerprint']},
                'corporateActions':{'verified':True,'source':'pipeline/completion/corporate-actions.json','unknownActionPolicy':'block_when_held'},
                'tradingStatus':{'verified':True,'source':'pipeline/trading-status-acceptance.json'},
                'dailyPriceLimits':{'verified':True,'source':'pipeline/completion/market-rule-evidence.json','ohlcViolationRows':0},
                'benchmark':{'verified':True,'source':'pipeline/benchmark-verification.json','sha256':benchmark['sha256']}}
            meta={'schema':'mquant-long-snapshot.v1','strategyId':'core_volume_price_trend_v1','variant':'historical_ohlcv_rank_v1',
                'universe':{'id':'all_a','membership':'point_in_time','includeDelisted':True},'minListedTradingDays':126,
                'evidence':evidence,'calendarYears':{str(y):{'verified':True,'source':'outputs/live-market-data/history-backfill/calendar.json',
                    'sessions':sum(d.startswith(str(y)) for d in calendar)} for y in (2023,2024,2025)},
                'requestedRange':{'start':'2023-01-01','end':'2025-12-31'},'warmupStart':calendar[0],
                'warmupPolicy':'250 preceding exchange sessions; unknown ST and unused first preclose stay null before base date',
                'valuationPolicy':'confirmed suspension; previous observed close adjusted only by effective historical factor; zero volume; untradable',
                'shareholderClass':'ordinary_public_market_small_shareholder; excludes issuer controller and designated large shareholder roles',
                'provenance':{'securityMasterSha256':digest(BASE/'security-master.json'),'statusDatabaseSha256':digest(BASE/'working/status-evidence.sqlite'),
                    'pricesDatabaseSha256':digest(WORK/'prices.sqlite'),'corporateActionsSha256':digest(WORK/'corporate-actions.json')},
                'createdAt':datetime.now(timezone.utc).isoformat()}
            atomic(folder/'meta.json',meta)
    finally:
        prices.close()
        status.close()
        for stream in streams.values():
            stream.close()
    if build:
        bundle.mkdir(parents=True,exist_ok=True)
        for name in (*[name+'.jsonl' for name in filenames],'meta.json'):
            (folder/name).replace(bundle/name)
        folder.rmdir()
        atomic(WORK/'bundle-publication.json',{'status':'passed','files':{p.name:digest(p) for p in bundle.iterdir() if p.name in (*[n+'.jsonl' for n in filenames],'meta.json')},
            'canRunBacktest':False,'nextStage':'full_all_a_factor_calculation'})
    print(json.dumps({k:v for k,v in report.items() if k not in ('issues','priceLimitViolations','delistingPhases','adjustmentMissing')},ensure_ascii=True),flush=True)
    return report


def ipo_lookup():
    value=read(WORK/'sources/ipo-prices.json',{})
    result=(value.get('data') or {}).get('result') or {}
    aliases={r['oldCode']:r['newCode'] for r in read(BASE/'security-master.json')['aliases']}
    output={aliases.get(r['SECURITY_CODE'],r['SECURITY_CODE']):r for r in result.get('data',[])}
    for row in read(WORK/'ipo-reference-overrides.json',{}).get('records',[]):
        if row['sourceSha256']!=digest(WORK/row['pdfFile']):
            raise ValueError('IPO发行价格的原公告哈希不匹配')
        output[row['SECURITY_CODE']]=row
    return output


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--build',action='store_true')
    parser.add_argument('--limit',type=int)
    args=parser.parse_args()
    assembly(args.build,args.limit)
