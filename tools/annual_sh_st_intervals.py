"""完整公告检索范围内重建ST事实区间；缺事件、歧义和锚点冲突均阻断对应区间。"""
from bisect import bisect_left,bisect_right
from collections import defaultdict,Counter
from datetime import date,timedelta,datetime,timezone
import json
from annual_alternate_sources import BASE,ROOT,atomic

def reconstruct(code,start,end,anchors,events,unresolved,calendar):
    anchors=sorted([a for a in anchors if start<=a['date']<=end],key=lambda a:a['date']);unique={}
    issues=[];intervals=[]
    for a in anchors:
        if a['date'] in unique and unique[a['date']]['isST']!=a['isST']:issues.append({'reason':'anchor_conflict','date':a['date']})
        unique[a['date']]=a
    anchors=list(unique.values());events=sorted(events,key=lambda r:(r['effectiveDate'],r['announcementId']))
    if not anchors:return [],[{'reason':'no_verified_initial_anchor','start':start,'end':end}]
    if anchors[0]['date']>start:issues.append({'reason':'uncovered_before_first_anchor','start':start,'end':(date.fromisoformat(anchors[0]['date'])-timedelta(days=1)).isoformat()})
    grouped=defaultdict(list)
    for e in events:
        if start<=e['effectiveDate']<=end:grouped[e['effectiveDate']].append(e)
    for index,seed in enumerate(anchors):
        next_anchor=anchors[index+1] if index+1<len(anchors) else None
        last=next_anchor['date'] if next_anchor else end
        output_end=(date.fromisoformat(last)-timedelta(days=1)).isoformat() if next_anchor else end
        flag=seed['isST'];name=seed.get('name');origin=seed['date'];cursor=origin;pieces=[];bad=[];evidence=[seed['sourceId']];phase=None
        for day,rows in sorted(grouped.items()):
            if day<origin or day>last:continue
            if len({r['afterIsST'] for r in rows})>1:bad.append({'reason':'conflicting_same_day_events','date':day,'ids':[r['announcementId'] for r in rows]});continue
            event=rows[0]
            if day==origin and event['afterIsST']==flag:
                evidence.extend(r['announcementId'] for r in rows);continue
            if event.get('beforeIsST') is not None and event['beforeIsST']!=flag:bad.append({'reason':'event_before_state_mismatch','date':day,'state':flag,'eventBefore':event['beforeIsST'],'ids':[r['announcementId'] for r in rows]})
            if day not in calendar:bad.append({'reason':'effective_date_not_session','date':day,'ids':[r['announcementId'] for r in rows]})
            if cursor<day:
                pieces.append({'start':cursor,'end':(date.fromisoformat(day)-timedelta(days=1)).isoformat(),'isST':flag,'historicalName':name,'tradingPhase':phase})
            flag=event['afterIsST'];name=event.get('afterName') or name;phase=event.get('tradingPhase') or phase;cursor=day;evidence.extend(r['announcementId'] for r in rows)
        pending=[r['announcementId'] for r in unresolved if origin<=r['publishedDate']<=last]
        if pending:bad.append({'reason':'unresolved_official_candidates','ids':pending})
        if next_anchor and flag!=next_anchor['isST']:bad.append({'reason':'year_end_anchor_mismatch','date':last,'computed':flag,'official':next_anchor['isST']})
        if cursor<=output_end:pieces.append({'start':cursor,'end':output_end,'isST':flag,'historicalName':name,'tradingPhase':phase})
        if bad:
            issues.extend({'start':origin,'end':output_end,**r} for r in bad)
            pieces=[{'start':origin,'end':origin,'isST':seed['isST'],'historicalName':seed.get('name'),'tradingPhase':None}]
        for p in pieces:
            if p['start']>p['end']:continue
            intervals.append({**p,'source':'sse.official_event_chain','sourceId':code+':'+p['start']+':'+p['end'],'evidenceIds':sorted(set(evidence)),'initialAnchorDate':origin,'catalogCoverageRequired':True})
    return intervals,issues

def build():
    primary=json.loads((BASE/'sh-st-announcement-index.json').read_text(encoding='utf-8'));secondary=json.loads((BASE/'sh-st-cninfo-index.json').read_text(encoding='utf-8'));ledger=json.loads((BASE/'sh-st-events.json').read_text(encoding='utf-8'))
    if not primary['complete'] or not secondary['complete'] or not ledger['pdfCollectionComplete']:raise ValueError('正式公告索引或正文尚未完成，禁止跨日期填状态')
    master=json.loads((BASE/'security-master.json').read_text(encoding='utf-8'));targets=set(master['targetCodes']);stocks=[r for r in master['records'] if r['exchange']=='sh' and r['code'] in targets]
    sessions=sorted(d for d in json.loads((ROOT/'outputs/live-market-data/history-backfill/calendar.json').read_text(encoding='utf-8'))['dates'] if '2022-12-30'<=d<='2025-12-31');session_set=set(sessions)
    anchor_rows=json.loads((BASE/'sh-st-anchors.json').read_text(encoding='utf-8'))['rows'];anchors=defaultdict(list);events=defaultdict(list);unresolved=defaultdict(list)
    for a in anchor_rows:
        if a['isST'] in ('0','1'):anchors[a['code']].append({'date':a['sessionDate'],'name':a['normalizedName'],'isST':a['isST'],'sourceId':'yearbook:'+a['sourceSha256']+':'+str(a['pdfPage'])})
    listing_path=BASE/'st-listing-anchors.json'
    if listing_path.exists():
        for a in json.loads(listing_path.read_text(encoding='utf-8'))['rows']:
            if a['isST'] in ('0','1'):anchors[a['code']].append({'date':a['date'],'name':a['name'],'isST':a['isST'],'sourceId':'listing:'+a['announcementId']})
    for e in ledger['records']:
        if e['status']=='verified_transition':events[e['code']].append(e)
        elif e['status']=='needs_review':unresolved[e['code']].append(e)
    result={};issues=[];expected=known=0
    for stock in stocks:
        code=stock['code'];start=max('2022-12-30',stock['listed_date']);end=min('2025-12-31',(date.fromisoformat(stock['delisted_date'])-timedelta(days=1)).isoformat()) if stock.get('delisted_date') else '2025-12-31'
        rows,bad=reconstruct(code,start,end,anchors[code],events[code],unresolved[code],session_set);result[code]=rows;issues.extend({'code':code,**r} for r in bad)
        expected+=bisect_right(sessions,end)-bisect_left(sessions,start)
        known+=sum(bisect_right(sessions,r['end'])-bisect_left(sessions,r['start']) for r in rows)
    out={'schema':'annual-sh-st-intervals.v1','updatedAt':datetime.now(timezone.utc).isoformat(),'scope':{'start':'2022-12-30','end':'2025-12-31','stocks':len(stocks)},'intervals':result,'issues':issues,'expectedRows':expected,'knownRows':known,'unknownRows':expected-known,'complete':known==expected and not issues,'counts':{'intervals':sum(map(len,result.values())),'issueTypes':dict(Counter(i['reason'] for i in issues))},'canRunBacktest':False,'note':'完整官方公告检索范围内从已核验锚点按生效日重建；含退市整理的区间必须携带tradingPhase，不能解释为普通正常股。'}
    atomic(BASE/'sh-st-intervals.json',out);print(json.dumps({k:v for k,v in out.items() if k not in ('intervals','issues')},ensure_ascii=True));print(json.dumps({'issues':issues[:18]},ensure_ascii=True));return out

if __name__=='__main__':build()
