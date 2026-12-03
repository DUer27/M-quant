"""核验深市上市首日边界、未变更简称四证券及北交所2020年起点，只填有证据的ST空缺。"""
from bisect import bisect_left
from collections import defaultdict,Counter
from datetime import datetime,timezone
from hashlib import sha256
import json,sqlite3
from annual_alternate_sources import BASE,ROOT,atomic
from annual_status_events import st_flag,normalized_name
from annual_st_overlay import refresh_coverage

def build():
    master=json.loads((BASE/'security-master.json').read_text(encoding='utf-8'));targets=set(master['targetCodes']);stocks={r['code']:r for r in master['records'] if r['code'] in targets};aliases={r['oldCode']:r['newCode'] for r in master['aliases']}
    calendar=sorted(json.loads((ROOT/'outputs/live-market-data/history-backfill/calendar.json').read_text(encoding='utf-8'))['dates'])
    official=json.loads((BASE/'sources/szse-short-name-history.json').read_text(encoding='utf-8'));names=defaultdict(list)
    for r in official['rows']:names[r['证券代码'].zfill(6)].append(r)
    bse=json.loads((BASE/'bse-events.json').read_text(encoding='utf-8'));unique={json.dumps(r,sort_keys=True,ensure_ascii=True):r for batch in bse for r in batch.get('records',[])}
    initial=json.loads((BASE/'bse-st-initial-events-2020.json').read_text(encoding='utf-8'))
    if not initial['complete']:raise ValueError('北交所初始事件尚未通过分页验收')
    for r in initial['records']:unique[json.dumps(r,sort_keys=True,ensure_ascii=True)]=r
    bj=defaultdict(list)
    for r in unique.values():
        code=aliases.get(r['companycode'],r['companycode'])
        if code in stocks and r.get('productType')=='10' and r.get('xxzqjb')=='T':bj[code].append(r)
    for rows in bj.values():rows.sort(key=lambda r:(r['publishdate'],r['typecode']))
    listing={r['code']:r for r in json.loads((BASE/'st-listing-anchors.json').read_text(encoding='utf-8'))['rows']};old_source={r['secCode']:r for r in json.loads((BASE/'sz-st-old-ipo-evidence.json').read_text(encoding='utf-8'))['records']}
    db=sqlite3.connect(BASE/'working/status-evidence.sqlite');missing=db.execute("SELECT code,date FROM status WHERE is_st IS NULL AND code NOT LIKE '6%' ORDER BY code,date").fetchall();facts=[];unknown=[]
    for code,day in missing:
        stock=stocks[code];flag=None;proof=None
        if stock['exchange']=='bj':
            for event in bj[code]:
                if event['publishdate']>day:break
                kind=event['typecode']
                if kind=='0501':flag='1';proof=event
                elif kind in ('0101','1000'):
                    candidate=st_flag(event['companyname'])
                    if candidate is not None:flag=candidate;proof=event
            source='bse.official_initial_and_name_events'
        elif code in old_source and code in listing:
            relevant=[r for r in names[code] if stock['listed_date']<r['变更日期']<='2025-12-31']
            risk=old_source[code]['riskCatalog']
            if not relevant and all(r['complete'] and not r['records'] for r in risk):flag=listing[code]['isST'];proof={'initialListing':listing[code],'officialNameHistoryRecordsAfterListing':0,'cninfoRiskQueries':risk}
            source='szse.verified_ipo_and_complete_unchanged_history'
        elif day==stock['listed_date']:
            at=bisect_left(calendar,day)
            if at<len(calendar)-1:
                next_day=calendar[at+1];rows=[r for r in names[code] if r['变更日期']==next_day and normalized_name(r['变更前简称']).startswith('N')]
                flags={st_flag(r['变更前简称']) for r in rows}
                if len(flags)==1 and None not in flags:flag=next(iter(flags));proof={'nextTradingDate':next_day,'officialChangeRows':rows,'scope':'仅IPO首日，由紧接的下一交易日正式变更前N简称核验；不向更早日期或其他区间外推。'}
            source='szse.official_ipo_day_previous_name'
        else:source=None
        if flag is None:unknown.append({'code':code,'date':day})
        else:facts.append({'code':code,'date':day,'isST':flag,'source':source,'evidence':proof})
    # 每条事实保留来源；相同事件可复用，事实表以代码+日期为键。
    db.execute('CREATE TABLE IF NOT EXISTS st_crossmarket_facts(code TEXT,date TEXT,is_st TEXT,source TEXT,evidence_id TEXT,PRIMARY KEY(code,date)) WITHOUT ROWID')
    db.execute('CREATE TABLE IF NOT EXISTS st_crossmarket_sources(evidence_id TEXT PRIMARY KEY,payload TEXT NOT NULL)')
    for row in facts:
        payload=json.dumps(row['evidence'],ensure_ascii=False,sort_keys=True);identifier=sha256(payload.encode('utf-8')).hexdigest()
        db.execute('INSERT OR REPLACE INTO st_crossmarket_sources VALUES(?,?)',(identifier,payload));db.execute('INSERT OR REPLACE INTO st_crossmarket_facts VALUES(?,?,?,?,?)',(row['code'],row['date'],row['isST'],row['source'],identifier))
        db.execute('UPDATE status SET is_st=?,st_source=? WHERE code=? AND date=? AND is_st IS NULL',(row['isST'],row['source'],row['code'],row['date']))
    db.commit();report=refresh_coverage(db)
    if db.execute('PRAGMA quick_check').fetchone()[0]!='ok':raise ValueError('跨市场ST边界补齐后数据库检查失败')
    stored=db.execute('SELECT code,date,is_st,source,evidence_id FROM st_crossmarket_facts ORDER BY code,date').fetchall();db.close()
    out={'schema':'annual-st-crossmarket-facts.v1','updatedAt':datetime.now(timezone.utc).isoformat(),'facts':[dict(zip(['code','date','isST','source','evidenceId'],r)) for r in stored],'sourceCounts':dict(Counter(r[3] for r in stored)),'appliedThisRun':len(facts),'remainingUnknown':unknown,'complete':not unknown,'canRunBacktest':False}
    atomic(BASE/'st-crossmarket-facts.json',out);print(json.dumps({'appliedThisRun':len(facts),'storedFacts':len(stored),'remainingUnknown':len(unknown),'examples':unknown[:12],'sources':out['sourceCounts'],'allMarketCounts':report['counts']},ensure_ascii=True),flush=True);return out

if __name__=='__main__':build()
