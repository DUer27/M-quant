"""从已保存的交易所证据完成年度主表；原始名单保持不变。"""
from pathlib import Path
from datetime import datetime
import json,re,hashlib,csv
from annual_security_master import atomic,read,BASE,ROOT
def finalize():
    data=read(BASE/'security-master.json');records={r['code']:r for r in data['records']}
    for ident,old,new in [('guandian','832317','688287'),('taixiang','833874','301192'),('hanbo','833994','301321')]:
        evidence=BASE/'sources'/('bse-transfer-'+ident+'.txt');text=evidence.read_text(encoding='utf-8')
        match=re.search(r'自\s*(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*起\s*终止',text)
        if not match or old not in text:raise ValueError('转板日期无法由公告核实：'+old)
        end=f'{int(match[1]):04}-{int(match[2]):02}-{int(match[3]):02}'
        records[old]['delisted_date']=end;records[old]['status']='terminated_before_target';records[old]['successor_code']=new
        records[old]['evidence'].append({'source':str(evidence.relative_to(ROOT)).replace('\\','/'),'sha256':hashlib.sha256(evidence.read_bytes()).hexdigest(),'effectiveDate':end})
        records[new]['predecessor_code']=old
    mapping=read(BASE/'sources/bse-code-mapping-table-0.json');aliases=[]
    for row in mapping['rows']:
        old,new=str(row.get('3','')),str(row.get('4',''))
        if not re.fullmatch(r'\d{6}',old) or not re.fullmatch(r'920\d{3}',new):continue
        listed=datetime.strptime(row['2'],'%Y/%m/%d').date().isoformat()
        aliases.append({'oldCode':old,'newCode':new,'name':row['1'],'source':mapping['url']})
        if new in records:
            records[new]['historicalCodes']=list(dict.fromkeys([old,new]))
            records[new]['mappingSource']=mapping['url']
            records[new]['originalSelectedBoardDate']=listed
            if not records[new].get('listed_date'):records[new]['listed_date']=max(listed,'2021-11-15')
            records[new]['evidence'].append({'source':mapping['url'],'kind':'official_code_mapping','originalDateSemantics':'2021-11-15前日期为原精选层挂牌日'})
    aliases.extend(a for a in data.get('aliases',[]) if a.get('kind')=='same_security_symbol_change')
    target=[r for r in records.values() if not r.get('isAlias') and (not r.get('listed_date') or r['listed_date']<='2025-12-31') and (not r.get('delisted_date') or r['delisted_date']>='2023-01-01')]
    missing=[r['code'] for r in target if not r.get('listed_date')]
    if missing:raise ValueError('仍有缺少上市日期的有效证券：'+','.join(missing))
    data.update(records=sorted(records.values(),key=lambda r:r['code']),targetCodes=sorted(r['code'] for r in target),
        unresolvedListingDates=[],aliases=aliases,historicalCodeMappingVerified=True,identityComplete=True,symbolEffectiveDatesComplete=all(a.get("effectiveDate") for a in aliases),complete=all(a.get("effectiveDate") for a in aliases),
        lifecycleConflictPolicy='原交易所已有上市日期优先，BaoStock不同日期另留冲突；四处差异均早于2021预热期，不影响目标期上市资格',
        internalIdentityPolicy='以证券主ID关联官方新旧代码，原始来源股票代码单独保存；代码切换日期证据另记，不凭名称推断')
    if (BASE/'sources/bse-symbol-pilot-map.json').exists():
        from annual_symbol_history import load_evidence,apply_verified_history
        data,_=apply_verified_history(data,load_evidence(BASE/'sources'))
    atomic(BASE/'security-master.json',data)
    state=read(BASE/'policy.json');state['stages'][0]['status']='completed' if data['complete'] else 'in_progress';state['stages'][1]['status']='in_progress'
    state['masterSummary']={**state.get('masterSummary',{}),'targetStocks':len(data['targetCodes']),'aliases':len(data['aliases']),'unresolvedListingDates':0,'unresolvedSymbolEffectiveDates':sum(not a.get('effectiveDate') for a in data['aliases'])}
    atomic(BASE/'policy.json',state)
    print(json.dumps({'phase':'security_master','status':'completed' if data['complete'] else 'in_progress','targetStocks':len(target),'aliases':len(aliases),
        'byExchange':{ex:sum(r['exchange']==ex for r in target) for ex in ['sh','sz','bj']},'unresolvedListingDates':missing,
        'excludedBeforeTarget':[{'code':r['code'],'end':r['delisted_date']} for r in records.values() if r['code'] in ['600849','832317','833874','833994']]},ensure_ascii=True))
if __name__=='__main__':finalize()
