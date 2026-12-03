"""将真实状态缓存、交易所事件和实际成交日线汇合到可审计的第二阶段证据库。"""
from pathlib import Path
from collections import defaultdict,Counter
from datetime import date,datetime,timezone
import csv,gzip,json,math,sqlite3,uuid
from annual_alternate_sources import BASE,ROOT,atomic
from annual_status_events import state_at,st_flag

def day(value):
    value=str(value or '')[:10]
    if len(value)==8 and value.isdigit():value=value[:4]+'-'+value[4:6]+'-'+value[6:]
    date.fromisoformat(value)
    return value

def suspension_on(event,session):
    start=day(event['startStopDate']);end=day(event['endStopDate']) if event.get('endStopDate') else None
    if event.get('controlType')!='TR':return False
    if event.get('type')=='LSTP':return event.get('stopTime')=='WH' and session==start
    if event.get('type')!='LXTP':return False
    # 终止日语义尚需逐条核对，仅确认严格位于终止日前的整日；边界不造状态。
    return start<=session and (end is None or session<end)

def combine(cache,interval,observed,suspended):
    st=cache.get('isST') if cache.get('isST') in ('0','1') else None
    st_source='baostock.cached' if st is not None else None
    trade=cache.get('tradestatus') if cache.get('tradestatus') in ('0','1') else None
    trade_source='baostock.cached' if trade is not None else None
    issues=[]
    if interval:
        if st is not None and st!=interval['isST']:
            issues.append('st_source_conflict');st=None;st_source='conflict'
        elif st is None:st=interval['isST'];st_source=interval['source']
    confirmations=[]
    if observed:confirmations.append(('1','observed_positive_volume_bar'))
    if suspended:confirmations.append(('0','exchange_suspension_event'))
    if trade is not None:confirmations.append((trade,'baostock.cached'))
    if len({x[0] for x in confirmations})>1:
        issues.append('trade_source_conflict');trade=None;trade_source='conflict'
    elif confirmations:
        trade,trade_source=confirmations[-1]
    return st,trade,st_source,trade_source,issues

def positive_bar(row):
    if not row or row.get("imputed") or row.get("usesFutureData") or row.get("source")=="neighbor_mean_estimate":return False
    try:
        numbers={f:float(row[f]) for f in ('open','high','low','close','volume','amount')}
        if not all(math.isfinite(x) for x in numbers.values()):return False
        o,h,l,c,v,a=(numbers[f] for f in ('open','high','low','close','volume','amount'))
        return min(o,h,l,c)>0 and v>0 and a>0 and h>=max(o,c,l) and l<=min(o,c,h)
    except (KeyError,TypeError,ValueError):return False

def build():
    master=json.loads((BASE/'security-master.json').read_text(encoding='utf-8-sig'));targets=set(master['targetCodes'])
    stocks=[r for r in master['records'] if r['code'] in targets]
    calendar=json.loads((ROOT/'outputs/live-market-data/history-backfill/calendar.json').read_text(encoding='utf-8-sig'))['dates']
    sessions=sorted(d for d in calendar if '2022-12-30'<=d<='2025-12-31')
    if not sessions or sessions[0]!='2022-12-30':raise ValueError('缺少回测起点前一交易日')
    names=json.loads((BASE/'szse-name-intervals.json').read_text(encoding='utf-8'))['intervals']
    from annual_st_overlay import load_sh_evidence,load_cross_evidence
    sh_names,sh_anchors=load_sh_evidence()
    cross_st=load_cross_evidence()
    sse=json.loads((BASE/'sse-suspensions.json').read_text(encoding='utf-8'))
    suspensions=defaultdict(list)
    for row in sse['rows']:
        if row['productCode'] in targets and row.get('controlType')=='TR':suspensions[row['productCode']].append(row)
    aliases={a['oldCode']:a['newCode'] for a in master['aliases']}
    bse_raw=json.loads((BASE/'bse-events.json').read_text(encoding='utf-8'))
    bse_unique={json.dumps(r,ensure_ascii=True,sort_keys=True):r for batch in bse_raw for r in batch.get('records',[])}
    bse=defaultdict(list)
    for row in bse_unique.values():
        code=aliases.get(row['companycode'],row['companycode'])
        if code in targets and row.get('productType')=='10' and row.get('xxzqjb')=='T':bse[code].append(row)
    for rows in bse.values():rows.sort(key=lambda r:(r['publishdate'],r['typecode']))
    folder=BASE/'working';folder.mkdir(exist_ok=True)
    temporary=folder/('status-evidence.'+uuid.uuid4().hex+'.sqlite')
    db=sqlite3.connect(temporary)
    db.executescript('PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; CREATE TABLE status(date TEXT,code TEXT,is_st TEXT,trade_status TEXT,st_source TEXT,trade_source TEXT,has_observed_bar INTEGER NOT NULL,PRIMARY KEY(code,date)) WITHOUT ROWID; CREATE TABLE issues(date TEXT,code TEXT,reason TEXT);')
    totals=Counter();by_exchange=defaultdict(Counter);per_stock=[];issue_examples=[]
    try:
        for index,stock in enumerate(stocks):
            code=stock['code'];counts=Counter();cache={};raw={};paths=[]
            cached=BASE/'raw/baostock'/(code+'.json.gz')
            if cached.exists():
                with gzip.open(cached,'rt',encoding='utf-8') as stream:value=json.load(stream)
                if value.get('errorCode')=='0':cache={r['date']:r for r in value.get('rows',[])}
            for provider in ('sina-none','tencent-none'):
                path=ROOT/'outputs/live-market-data/history-archive/daily'/provider/(code+'.csv')
                if path.exists():paths.append(path)
            for path in reversed(paths):
                with path.open(encoding='utf-8-sig',newline='') as stream:
                    for row in csv.DictReader(stream):
                        if '2022-12-30'<=row['date']<='2025-12-31':
                            if row.get('code')!=code or row.get('adjust')!='none':raise ValueError('行情身份或原价口径错误：'+code)
                            raw[row['date']]=row
            rows=[];issues=[]
            for session in sessions:
                if session<stock['listed_date'] or stock.get('delisted_date') and session>=stock['delisted_date']:continue
                observed=positive_bar(raw.get(session));interval=state_at(names.get(code,[]),session)
                if stock['exchange']=='sh':interval=state_at(sh_names.get(code,[]),session) or sh_anchors.get((code,session))
                suspended=any(suspension_on(e,session) for e in suspensions[code])
                if stock['exchange']=='bj':
                    # 北交所上市提示提供初始简称；之后只使用明确风险警示/简称变更事件。
                    st_value=None;st_origin=None;halted=None
                    for event in bse[code]:
                        if event['publishdate']>session:break
                        kind=event['typecode']
                        if kind=='0501':st_value='1';st_origin=event['publishdate']
                        elif kind in ('0101','1000'):
                            st_value=st_flag(event['companyname']);st_origin=event['publishdate']
                        if kind=='0600':halted=True
                        elif kind=='0700':halted=False
                    if st_value is not None:interval={'isST':st_value,'source':'bse.official_events','effectiveDate':st_origin}
                    suspended=halted is True
                if interval is None:interval=cross_st.get((code,session))
                st,trade,ss,ts,problems=combine(cache.get(session,{}),interval,observed,suspended)
                counts['expectedRows']+=1
                if observed:counts['observedTradingRows']+=1
                if st is None:counts['missingStRows']+=1
                if trade is None:counts['missingTradeStatusRows']+=1
                if st is not None and trade is not None:counts['resolvedStatusRows']+=1
                if trade=='0':counts['confirmedSuspendedRows']+=1
                if not observed and trade!='0':counts['unexplainedPriceRows']+=1
                for problem in problems:
                    counts['conflicts']+=1;issues.append((session,code,problem))
                    if len(issue_examples)<40:issue_examples.append({'date':session,'code':code,'reason':problem})
                rows.append((session,code,st,trade,ss,ts,int(observed)))
            db.executemany('INSERT INTO status VALUES(?,?,?,?,?,?,?)',rows)
            db.executemany('INSERT INTO issues VALUES(?,?,?)',issues)
            totals.update(counts);by_exchange[stock['exchange']].update(counts)
            per_stock.append({'code':code,'exchange':stock['exchange'],**dict(counts)})
            if (index+1)%250==0 or index+1==len(stocks):
                db.commit();progress={'state':'assembling_status_evidence','processed':index+1,'total':len(stocks),**dict(totals)}
                atomic(BASE/'status-assembly-progress.json',progress);print(json.dumps(progress,ensure_ascii=True),flush=True)
        db.commit()
        if db.execute('PRAGMA quick_check').fetchone()[0]!='ok':raise ValueError('证据库完整性校验失败')
    finally:db.close()
    destination=folder/'status-evidence.sqlite';temporary.replace(destination)
    out={'schema':'annual-status-coverage.v1','updatedAt':datetime.now(timezone.utc).isoformat(),'state':'partial','requestedRange':{'start':'2023-01-01','end':'2025-12-31'},'includesBaseDate':'2022-12-30','targetStocks':len(stocks),'counts':dict(totals),'byExchange':{k:dict(v) for k,v in by_exchange.items()},'sources':{'baostock':'成功缓存，仅离线复用，拒绝访问后未重试','szse':'官方历史简称变更，仅生效区间内识别ST','sse':'官方历史停复牌记录，排除转债转股，未确认的终止日边界保留未知','bse':'官方股票上市、简称、风险警示及停复牌提示','observedBars':'真实正成交量和成交额日线可确认当日有交易，缺K线不推断停牌'},'issueExamples':issue_examples,'database':str(destination.relative_to(ROOT)).replace('\\','/'),'databaseKind':'mutable_stage2_evidence_not_frozen_backtest_snapshot','stocks':per_stock,'canRunBacktest':False,'blockers':['历史ST状态仍有未知日期，主要集中于沪市', '停复牌交易状态仍有未知日期', '2条交易状态来源冲突尚未裁定', '公司行动派息日和送转上市日尚有缺口', '每日涨跌停价格及特殊交易阶段证据尚未核齐', '足够的前置预热和全A截面因子重算尚未验收', '完整三年的沪深300基准尚未通过年度准入核验', '冻结快照与2023—2025整段真实验收尚未完成']}
    if not master.get('symbolEffectiveDatesComplete'):out['blockers'].insert(0,'历史代码切换生效日期尚待核验')
    if not totals['missingStRows']:out['blockers']=[b for b in out['blockers'] if not b.startswith('历史ST状态仍有未知日期')]
    out['sources']['sseSt']='官方历史年末锚点、双源完整公告索引与正式正文生效日、IPO上市起点核验；保留退市整理阶段'
    out['sources']['crossMarketSt']='深市IPO首日及四只历史未变更简称证券专项证据，北交所2020年初始交易提示；只补有来源的ST事实'
    atomic(BASE/'status-coverage.json',out)
    atomic(BASE/'collection-status.json',{'phase':'status_actions_gaps','state':'partial_alternative_sources_connected','updatedAt':out['updatedAt'],'targetStocks':len(stocks),'sourceStates':{'baostock':{'state':'disabled_access_denied'},'szse':{'state':'connected'},'sse':{'state':'connected'},'bse':{'state':'connected'}},'coverage':dict(totals),'canRunBacktest':False})
    atomic(BASE/'status-assembly-progress.json',{'state':'completed','phase':'coverage_audit','processed':len(stocks),'total':len(stocks),'updatedAt':out['updatedAt'],**dict(totals)})
    print(json.dumps({k:v for k,v in out.items() if k not in ('stocks','sources','issueExamples')},ensure_ascii=True),flush=True)

if __name__=='__main__':build()
