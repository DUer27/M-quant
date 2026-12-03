"""将核实的ST事实叠加到工作库；只修改ST列，保留行情和交易状态。"""
from collections import Counter,defaultdict
from datetime import datetime,timezone
import json,sqlite3
from annual_alternate_sources import BASE,ROOT,atomic
from annual_status_events import state_at

def load_sh_evidence():
    anchors=json.loads((BASE/'sh-st-anchors.json').read_text(encoding='utf-8'))['rows']
    anchor_map={(r['code'],r['sessionDate']):{**r,'sourceDocument':r['source'],'source':'sse.official_year_end_anchor'} for r in anchors}
    path=BASE/'sh-st-intervals.json';intervals=json.loads(path.read_text(encoding='utf-8')).get('intervals',{}) if path.exists() else {}
    return intervals,anchor_map

def load_cross_evidence():
    path=BASE/'st-crossmarket-facts.json'
    if not path.exists():return {}
    return {(r['code'],r['date']):{'isST':r['isST'],'source':r['source']} for r in json.loads(path.read_text(encoding='utf-8'))['facts']}

def refresh_coverage(db):
    path=BASE/'status-coverage.json';report=json.loads(path.read_text(encoding='utf-8'));master=json.loads((BASE/'security-master.json').read_text(encoding='utf-8'));exchanges={r['code']:r['exchange'] for r in master['records']};total=Counter();by=defaultdict(Counter);stocks=[]
    query='''SELECT code,COUNT(*),SUM(has_observed_bar),SUM(is_st IS NOT NULL AND trade_status IS NOT NULL),SUM(is_st IS NULL),SUM(trade_status IS NULL),SUM(trade_status='0'),SUM(has_observed_bar=0 AND (trade_status IS NULL OR trade_status<>'0')) FROM status GROUP BY code'''
    issues=dict(db.execute('SELECT code,COUNT(*) FROM issues GROUP BY code'))
    fields=['expectedRows','observedTradingRows','resolvedStatusRows','missingStRows','missingTradeStatusRows','confirmedSuspendedRows','unexplainedPriceRows']
    for code,*values in db.execute(query):
        counts={key:int(value or 0) for key,value in zip(fields,values)};counts['conflicts']=issues.get(code,0);exchange=exchanges[code]
        stocks.append({'code':code,'exchange':exchange,**counts});total.update(counts);by[exchange].update(counts)
    report.update(updatedAt=datetime.now(timezone.utc).isoformat(),counts=dict(total),byExchange={k:dict(v) for k,v in by.items()},stocks=stocks,canRunBacktest=False)
    report.setdefault('sources',{})['sseSt']='官方历史年末简称锚点及已核验正式变更事件；未知不默认正常，工作库不代表冻结快照'
    report['blockers']=[b for b in report['blockers'] if not b.startswith('历史ST状态仍有未知日期')]
    if total['missingStRows']:report['blockers'].insert(0,'历史ST状态仍有'+str(total['missingStRows'])+'个证券日待核验')
    atomic(path,report)
    collection=json.loads((BASE/'collection-status.json').read_text(encoding='utf-8'));collection.update(coverage=dict(total),updatedAt=report['updatedAt'],canRunBacktest=False);atomic(BASE/'collection-status.json',collection)
    return report

def apply():
    intervals,anchors=load_sh_evidence();path=BASE/'working/status-evidence.sqlite';db=sqlite3.connect(path);backup=path.with_name('status-evidence.before-st.sqlite')
    if not backup.exists():
        destination=sqlite3.connect(backup);db.backup(destination);destination.close()
    before=dict(db.execute("SELECT COALESCE(trade_status,'unknown'),COUNT(*) FROM status GROUP BY trade_status"))
    db.execute('CREATE TABLE IF NOT EXISTS st_fact_sources(source_id TEXT PRIMARY KEY,kind TEXT NOT NULL,payload TEXT NOT NULL)')
    db.execute('CREATE TABLE IF NOT EXISTS st_verified_intervals(code TEXT,start TEXT,end TEXT,is_st TEXT,source_id TEXT,PRIMARY KEY(code,start,end)) WITHOUT ROWID')
    db.execute('CREATE TABLE IF NOT EXISTS st_verified_anchors(code TEXT,date TEXT,is_st TEXT,source_id TEXT,PRIMARY KEY(code,date)) WITHOUT ROWID')
    changed=0;conflicts=[]
    def update(code,start,end,flag,source):
        nonlocal changed
        if flag not in ('0','1'):return
        bad=db.execute("SELECT date,is_st,st_source FROM status WHERE code=? AND date BETWEEN ? AND ? AND is_st IS NOT NULL AND is_st<>? AND st_source NOT LIKE 'sse.official_%'",(code,start,end,flag)).fetchall()
        bad_dates={r[0] for r in bad}
        for d,old,old_source in bad:conflicts.append({'code':code,'date':d,'before':old,'beforeSource':old_source,'proposed':flag,'proposedSource':source})
        if bad_dates:
            for d, in db.execute('SELECT date FROM status WHERE code=? AND date BETWEEN ? AND ?',(code,start,end)).fetchall():
                if d not in bad_dates:changed+=db.execute('UPDATE status SET is_st=?,st_source=? WHERE code=? AND date=?',(flag,source,code,d)).rowcount
        else:changed+=db.execute('UPDATE status SET is_st=?,st_source=? WHERE code=? AND date BETWEEN ? AND ?',(flag,source,code,start,end)).rowcount
    for code,rows in intervals.items():
        for row in rows:
            source_id=row.get('sourceId') or 'sse_interval:'+code+':'+row['start']
            db.execute('INSERT OR REPLACE INTO st_fact_sources VALUES(?,?,?)',(source_id,'official_event_chain',json.dumps(row,ensure_ascii=False)))
            db.execute('INSERT OR REPLACE INTO st_verified_intervals VALUES(?,?,?,?,?)',(code,row['start'],row['end'],row['isST'],source_id));update(code,row['start'],row['end'],row['isST'],'sse.official_event_chain')
    for (code,day),row in anchors.items():
        source_id='sse_yearbook:'+code+':'+day;flag=row['isST']
        db.execute('INSERT OR REPLACE INTO st_fact_sources VALUES(?,?,?)',(source_id,'official_year_end_anchor',json.dumps(row,ensure_ascii=False)))
        db.execute('INSERT OR REPLACE INTO st_verified_anchors VALUES(?,?,?,?)',(code,day,flag,source_id));update(code,day,day,flag,'sse.official_year_end_anchor')
    db.commit()
    after=dict(db.execute("SELECT COALESCE(trade_status,'unknown'),COUNT(*) FROM status GROUP BY trade_status"))
    if before!=after:raise ValueError('ST更新不应更改交易状态数量')
    if db.execute('PRAGMA quick_check').fetchone()[0]!='ok':raise ValueError('ST更新后工作库完整性检查失败')
    report=refresh_coverage(db);db.close()
    out={'schema':'annual-st-overlay-audit.v1','updatedAt':report['updatedAt'],'appliedRowsIncludingAnchorOverlap':changed,'anchorFacts':len(anchors),'intervalStocks':len(intervals),'sourceConflicts':conflicts,'tradeStatusUnchanged':True,'counts':report['counts'],'shCounts':report['byExchange']['sh'],'canRunBacktest':False}
    atomic(BASE/'sh-st-overlay-audit.json',out);print(json.dumps(out,ensure_ascii=True),flush=True);return out

if __name__=='__main__':apply()
