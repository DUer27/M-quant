"""以交易所完整停复牌记录裁定逐日状态；保留ST验收及原始行情不变。"""
import argparse
import bisect
import collections
import hashlib
import json
import re
import sqlite3
from datetime import datetime, timedelta, timezone

from annual_completion_sources import BASE, WORK
from prepare_long_backtest import ROOT, atomic, read


def stamp(value):
    text = str(value or '').strip()
    if not re.match(r'^\d{4}-\d{2}-\d{2}', text):
        return None
    day = text[:10]
    datetime.fromisoformat(day)
    rest = text[10:].strip()
    return (day, '09:30:00' if not rest or '开市' in rest else rest)


def szse_intervals(records, observed_dates=()):
    starts, resumes = [], []
    for row in records:
        start, end = stamp(row.get('停牌时间')), stamp(row.get('复牌时间'))
        if end:
            resumes.append(end)
        if start:
            starts.append((start, end, row))
    output = []
    for start, end, row in starts:
        if not end:
            later = [t for t in resumes if t >= start]
            # 没有闭合记录时只证明起始当日，旧停牌记录不得无限外推多年。
            end = min(later) if later else (start[0], '15:00:00')
            # 开放停牌与多年后另一事项复牌不能硬配；中间真实成交即可否定这种配对。
            if any(start[0] < d < end[0] for d in observed_dates):
                end = (start[0], '15:00:00')
        start_day = start[0]
        if start[1] > '09:30:00':
            start_day = (datetime.fromisoformat(start_day)+timedelta(days=1)).date().isoformat()
        end_day = end[0] if end else '2025-12-31'
        # 官方复牌日为开市恢复时不属于整日停牌；盘中复牌同样不视作整日停牌。
        if end and end[1] < '15:00:00':
            end_day = (datetime.fromisoformat(end_day)-timedelta(days=1)).date().isoformat()
        if start_day <= end_day:
            output.append({'start': start_day, 'end': end_day, 'source': 'szse.report.1798', 'row': row})
    return output


def load_intervals():
    master = read(BASE/'security-master.json')
    aliases = {r['oldCode']: r['newCode'] for r in master['aliases']}
    targets = set(master['targetCodes'])
    result = collections.defaultdict(list)
    source = read(WORK/'szse-halts-export.json')
    if not source or source.get('complete') is not True:
        raise ValueError('必须先完成深交所历史停复牌导出并核对全部记录数')
    groups = collections.defaultdict(list)
    for row in source['rows']:
        code = aliases.get(row['证券代码'], row['证券代码'])
        if code in targets:
            groups[code].append(row)
    prices = sqlite3.connect((WORK/'prices.sqlite').resolve().as_uri()+'?mode=ro',uri=True)
    try:
        for code, rows in groups.items():
            observed = [r[0] for r in prices.execute('SELECT date FROM prices WHERE code=? AND volume>0 AND amount>0 ORDER BY date',(code,))]
            result[code].extend(szse_intervals(rows, observed))
    finally:
        prices.close()
    # 上交所截止日包含在停牌区间内。官方单日查询在截止日返回1条，次日返回0条。
    boundary = read(WORK/'sources/sse-halt-boundary.json')['data']
    following = read(WORK/'sources/sse-after-boundary.json')['data']
    if len(boundary.get('result', [])) != 1 or following.get('result') != []:
        raise ValueError('上交所停牌截止日语义证据不足')
    for row in read(BASE/'sse-suspensions.json')['rows']:
        if row.get('controlType') != 'TR' or row['productCode'] not in targets:
            continue
        def day(v):
            return v[:4]+'-'+v[4:6]+'-'+v[6:]
        start = day(row['startStopDate'])
        if row.get('type') == 'LXTP':
            end = day(row['endStopDate']) if row.get('endStopDate') else '2025-12-31'
        elif row.get('type') == 'LSTP' and row.get('stopTime') == 'WH':
            end = start
        else:
            continue
        result[row['productCode']].append({'start': start, 'end': end, 'source': 'sse.GW_PL_JYTS_TFPXX.inclusive_end', 'row': row})
    atomic(WORK/'halt-intervals.json', {'schema': 'annual-halt-intervals.v1', 'intervals': dict(result),
        'szseSourceSha256': source['sourceSha256'], 'sseBoundaryEvidence': ['sources/sse-halt-boundary.json', 'sources/sse-after-boundary.json']})
    return result


def independent_conflicts():
    """两条已知冲突均保留原缓存，按独立证据给出明确裁定。"""
    result = {}
    q = read(WORK/'sources/tencent-002087-conflict.json')
    rows = q['data']['data']['sz002087']['day']
    observed = next((r for r in rows if r[0] == '2024-06-13'), None)
    if observed and observed[1:5] == ['0.170', '0.160', '0.180', '0.160'] and float(observed[5]) > 0:
        result[('002087','2024-06-13')] = {'value': '1', 'source': 'sina_and_tencent_observed_ohlc',
            'evidence': 'sources/tencent-002087-conflict.json', 'reason': '两独立报价源实际成交OHLC一致，原状态缓存0被裁定不采用'}
    # 002647仍须官方整日停牌记录确认；腾讯缺行本身不作为停牌证据。
    return result


def reconcile(apply=False):
    intervals = load_intervals()
    master = read(BASE/'security-master.json')
    exchange = {r['code']: r['exchange'] for r in master['records'] if r['code'] in set(master['targetCodes'])}
    calendar = [d for d in read(ROOT/'outputs/live-market-data/history-backfill/calendar.json')['dates'] if '2022-12-30' <= d <= '2025-12-31']
    facts = {}
    for code, rows in intervals.items():
        for row in rows:
            for day in calendar[bisect.bisect_left(calendar,row['start']):bisect.bisect_right(calendar,row['end'])]:
                facts[(code,day)] = {'value': '0', 'source': row['source'], 'row': row['row']}
    overrides = independent_conflicts()
    if ('002647','2025-03-12') in facts:
        fact = facts[('002647','2025-03-12')]
        fact.update(rejectObservedBar=True, reason='官方整日停牌且缓存状态为0；新浪该日完整复制前一交易日量价，腾讯也没有该日成交记录',
                    additionalEvidence='sources/tencent-002647-conflict.json')
        overrides[('002647','2025-03-12')] = fact
    facts.update(overrides)
    path = BASE/'working/status-evidence.sqlite'
    db = sqlite3.connect(path.resolve().as_uri()+('?mode=rw' if apply else '?mode=ro'), uri=True)
    db.row_factory = sqlite3.Row
    changes, conflicts = [], []
    try:
        before = dict(db.execute("SELECT count(*) n,sum(is_st IS NULL) missing_st,sum(trade_status IS NULL) missing_trade FROM status").fetchone())
        for (code,day), fact in sorted(facts.items()):
            old = db.execute('SELECT * FROM status WHERE code=? AND date=?', (code,day)).fetchone()
            if old is None:
                continue
            rejected = fact.get('rejectObservedBar', False)
            if fact['value'] == '0' and old['has_observed_bar'] and not rejected:
                conflicts.append({'code':code,'date':day,'observed':dict(old),'fact':fact})
                continue
            if old['trade_status'] != fact['value'] or rejected and old['has_observed_bar']:
                changes.append({'code':code,'date':day,'old':dict(old),'fact':fact})
        if apply:
            backup = WORK/'status-before-trade-completion.sqlite'
            if not backup.exists():
                copy = sqlite3.connect(backup)
                try:
                    db.backup(copy)
                finally:
                    copy.close()
            db.execute('CREATE TABLE IF NOT EXISTS trade_completion_facts(code TEXT,date TEXT,payload TEXT,PRIMARY KEY(code,date))')
            for change in changes:
                fact = change['fact']
                db.execute('INSERT OR REPLACE INTO trade_completion_facts VALUES(?,?,?)',
                    (change['code'],change['date'],json.dumps(change,ensure_ascii=False)))
                db.execute('UPDATE status SET trade_status=?,trade_source=?,has_observed_bar=? WHERE code=? AND date=?',
                    (fact['value'],fact['source'],0 if fact.get('rejectObservedBar') else change['old']['has_observed_bar'],change['code'],change['date']))
                db.execute("DELETE FROM issues WHERE code=? AND date=? AND reason='trade_source_conflict'",(change['code'],change['date']))
            after = dict(db.execute("SELECT count(*) n,sum(is_st IS NULL) missing_st,sum(trade_status IS NULL) missing_trade FROM status").fetchone())
            if after['n'] != before['n'] or after['missing_st'] != before['missing_st']:
                raise ValueError('更新改变了证券日数量或ST验收，不提交')
            db.commit()
        else:
            after = before
        report = {'schema':'annual-trade-reconciliation.v1','status':'passed' if after['missing_trade']==0 and not conflicts else 'partial',
            'applied':apply,'checkedAt':datetime.now(timezone.utc).isoformat(),'before':before,'after':after,
            'proposedOrAppliedChanges':len(changes),'newSourceConflicts':len(conflicts),'conflicts':conflicts,
            'changes':changes,'canRunBacktest':False}
        atomic(WORK/'trade-reconciliation.json',report)
        print(json.dumps({k:v for k,v in report.items() if k not in ('changes','conflicts')},ensure_ascii=True),flush=True)
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--apply',action='store_true')
    args = parser.parse_args()
    reconcile(args.apply)
