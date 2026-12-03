"""历史简称事件标准化；未知状态保持未知，按生效日重建，不读取当前简称列。"""
from collections import defaultdict
from datetime import date, timedelta
from bisect import bisect_right
from pathlib import Path
import argparse,gzip,json,re,unicodedata
from annual_alternate_sources import BASE,ROOT,atomic

def normalized_name(name):
    return re.sub(r'\s+','',unicodedata.normalize('NFKC',str(name or ''))).upper().translate(str.maketrans({'∗':'*','⋆':'*','﹡':'*'}))

def st_flag(name):
    value=normalized_name(name)
    value=re.sub(r'^(?:(?:XD|XR|DR))+','',value)
    if not value or value in ('-','--','NONE','NAN'): return None
    if value.startswith(('PT','退市')) or value.endswith('退'): return None
    return '1' if re.match(r'^(?:S|G)?\*?ST',value) else '0'

def name_intervals(events,listed,start,end):
    """每个区间两侧名称交叉核对；链条不连续则留缺口。首条前名不外推到上市日。"""
    grouped=defaultdict(set)
    for item in events:
        day=str(item['effectiveDate'])[:10]; date.fromisoformat(day)
        grouped[day].add((str(item.get('before','')),str(item.get('after',''))))
    dates=sorted(grouped); intervals=[]; conflicts=[]
    # 使用首个变更前名只能证明当次变更前状态，不能证明此前多年未发生漏报变更。
    for index,day in enumerate(dates):
        pairs=grouped[day]
        if len(pairs)!=1:
            conflicts.append({'date':day,'reason':'同日简称事件冲突','values':sorted(pairs)});continue
        before,after=next(iter(pairs));flag=st_flag(after)
        next_day=dates[index+1] if index+1<len(dates) else None
        stop=(date.fromisoformat(next_day)-timedelta(days=1)).isoformat() if next_day else end
        if next_day and len(grouped[next_day])==1:
            next_before=next(iter(grouped[next_day]))[0]
            if normalized_name(after)!=normalized_name(next_before):
                conflicts.append({'date':day,'nextDate':next_day,'reason':'相邻事件名称不连续','after':after,'nextBefore':next_before});continue
        if flag is None or day>end or stop<start: continue
        intervals.append({'start':max(day,start,listed),'end':min(stop,end),'historicalName':after,'isST':flag,'effectiveDate':day,'source':'szse.short_name_history'})
    return [x for x in intervals if x['start']<=x['end']],conflicts

def state_at(intervals,day):
    for item in intervals:
        if item['start']<=day<=item['end']: return item
    return None

def build():
    master=json.loads((BASE/'security-master.json').read_text(encoding='utf-8-sig'));targets=set(master['targetCodes'])
    source=json.loads((BASE/'sources/szse-short-name-history.json').read_text(encoding='utf-8'))
    required={'变更日期','证券代码','变更前简称','变更后简称'}
    if not required.issubset(source['columns']): raise ValueError('深交所字段缺失')
    aliases={a['oldCode']:a['newCode'] for a in master.get('aliases',[])}
    groups=defaultdict(list)
    for row in source['rows']:
        original=row['证券代码'].zfill(6);code=aliases.get(original,original)
        if code not in targets:continue
        groups[code].append({'effectiveDate':row['变更日期'],'before':row['变更前简称'],'after':row['变更后简称']})
    for alias in master.get('aliases',[]):
        if alias.get('kind')=='same_security_symbol_change':groups[alias['newCode']].append({'effectiveDate':alias['effectiveDate'],'before':alias['beforeName'],'after':alias['afterName']})
    result={};conflicts=[];matches=mismatches=0;examples=[];unknown=[]
    for stock in master['records']:
        code=stock['code']
        if code not in targets or stock['exchange']!='sz':continue
        end=min('2025-12-31',(date.fromisoformat(stock['delisted_date'])-timedelta(days=1)).isoformat()) if stock.get('delisted_date') else '2025-12-31'
        intervals,bad=name_intervals(groups[code],stock['listed_date'],'2022-12-30',end)
        result[code]=intervals
        conflicts.extend({'code':code,**item} for item in bad if item['date']<='2025-12-31' and item.get('nextDate','9999')>='2022-12-30')
        if not intervals:unknown.append(code)
        cache=BASE/'raw/baostock'/(code+'.json.gz')
        if cache.exists():
            with gzip.open(cache,'rt',encoding='utf-8') as stream:cached=json.load(stream)
            for row in cached.get('rows',[]):
                if not '2022-12-30'<=row['date']<='2025-12-31' or row.get('isST') not in ('0','1'):continue
                interval=state_at(intervals,row['date'])
                if not interval:continue
                if interval['isST']==row['isST']:matches+=1
                else:
                    mismatches+=1
                    if len(examples)<40:examples.append({'code':code,'date':row['date'],'official':interval['isST'],'cache':row['isST'],'name':interval['historicalName']})
    out={'schema':'annual-historical-name-intervals.v1','source':source['source'],'retrievedAt':source['retrievedAt'],
        'sourceRecords':len(source['rows']),'targetStocks':len(result),'stocksWithIntervals':sum(bool(v) for v in result.values()),
        'intervals':result,'conflicts':conflicts,'stocksWithoutIntervals':unknown,'complete':False,
        'crossCheck':{'matchingRows':matches,'conflictingRows':mismatches,'examples':examples},
        'note':'仅使用变更后简称及生效日期。无事件证券、事件链冲突及未被事件覆盖日期保持未知；当前证券简称列不用于历史。'}
    atomic(BASE/'szse-name-intervals.json',out)
    print(json.dumps({k:v for k,v in out.items() if k not in ('intervals','note')},ensure_ascii=True),flush=True)
    return out

if __name__=='__main__':build()
