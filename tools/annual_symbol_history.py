"""以北交所正式公告和附件核实历史代码；证券主ID与当日交易代码分别保存。"""
from pathlib import Path
from copy import deepcopy
from collections import Counter
from datetime import date,datetime,timezone
from hashlib import sha256
import argparse,csv,json,re
from annual_alternate_sources import ROOT,BASE,atomic

def read(path):return json.loads(Path(path).read_text(encoding='utf-8-sig'))
def date_from_notice(value,pilot):
    if value.get('status')!=200:raise ValueError('官方切换公告未成功保存')
    text=re.sub(r'\s+','',value['text'])
    label='试点股票' if pilot else '存量股票'
    match=re.search(r'自(\d{4})年(\d{1,2})月(\d{1,2})日起，本所(?:将)?为'+label+r'启用新证券代码',text)
    if not match:raise ValueError('无法从正式启用条款提取日期，不能使用测试日期')
    result=f'{int(match[1]):04}-{int(match[2]):02}-{int(match[3]):02}';date.fromisoformat(result)
    return result

def load_evidence(sources):
    sources=Path(sources)
    pilot=read(sources/'bse-symbol-pilot-notice.json');batch=read(sources/'bse-symbol-full-notice.json');listing=read(sources/'bse-symbol-pilot-map.json');official=read(sources/'bse-code-mapping-table-0.json')
    if sha256((sources/'bse-symbol-pilot-map.docx').read_bytes()).hexdigest()!=listing['sha256']:raise ValueError('官方试点附件哈希不符')
    pilot_map={row[3]:row[4] for row in listing['rows'][1:] if len(row)==5 and re.fullmatch(r'\d{6}',row[3]) and re.fullmatch(r'920\d{3}',row[4])}
    full_map={str(row['3']):str(row['4']) for row in official['rows'] if re.fullmatch(r'\d{6}',str(row.get('3',''))) and re.fullmatch(r'920\d{3}',str(row.get('4','')))}
    if len(pilot_map)!=6 or len(full_map)!=248 or any(full_map.get(old)!=new for old,new in pilot_map.items()):raise ValueError('试点附件与248组官方对照表不一致')
    pilot_date=date_from_notice(pilot,True);batch_date=date_from_notice(batch,False)
    if pilot_date>=batch_date:raise ValueError('批次日期顺序异常')
    if '其他242只' not in re.sub(r'\s+','',pilot['text']):raise ValueError('非试点范围证据缺失')
    return {'pilotDate':pilot_date,'batchDate':batch_date,'pilotMap':pilot_map,'fullMap':full_map,'mappingSource':official['url'],'pilotSource':pilot['source'],'batchSource':batch['source'],'pilotListSource':listing['source'],'pilotSha256':sha256(pilot['text'].encode('utf-8')).hexdigest(),'batchSha256':sha256(batch['text'].encode('utf-8')).hexdigest()}

def apply_verified_history(master,evidence):
    result=deepcopy(master);records={row['code']:row for row in result['records']};targets=set(result['targetCodes']);old_seen=set();new_seen=set();batch_counts=Counter()
    for alias in result['aliases']:
        old,new=alias['oldCode'],alias['newCode']
        if old in old_seen or new in new_seen:raise ValueError('代码映射不是一一对应，必须先核对冲突')
        old_seen.add(old);new_seen.add(new)
        if new not in records:raise ValueError('新代码缺少证券主ID：'+new)
        if new.startswith('920'):
            if evidence['fullMap'].get(old)!=new:raise ValueError('映射不在官方对照表：'+old)
            pilot=old in evidence['pilotMap'];effective=evidence['pilotDate'] if pilot else evidence['batchDate'];source=evidence['pilotSource'] if pilot else evidence['batchSource'];key='pilot' if pilot else 'batch'
            if alias.get('effectiveDate') and alias['effectiveDate']!=effective:raise ValueError('已存生效日与正式公告冲突：'+old)
            alias.update(effectiveDate=effective,effectiveDateSource=source,effectiveDateSourceSha256=evidence['pilotSha256'] if pilot else evidence['batchSha256'],effectiveDateVerified=True,exchange='bj',kind='bse_symbol_change',batch=key,pilotListSource=evidence['pilotListSource'] if pilot else None)
            batch_counts[key]+=1
        elif not alias.get('effectiveDate'):raise ValueError('其他交易所更码日期缺失：'+old)
        effective=alias['effectiveDate'];date.fromisoformat(effective)
        stock=records[new];listed=stock['listed_date'];end=stock.get('delisted_date')
        if listed>=effective or end and end<=effective:raise ValueError('代码切换与证券生命周期冲突：'+old)
        if old in targets:raise ValueError('新旧代码同时成为目标证券：'+old)
        stock['historicalCodes']=[old,new]
        stock['symbolHistory']=[{'code':old,'validFrom':listed,'validToExclusive':effective,'source':alias.get('effectiveDateSource',alias['source'])},{'code':new,'validFrom':effective,'validToExclusive':end,'source':alias.get('effectiveDateSource',alias['source'])}]
        stock['canonicalCode']=new
    if dict(batch_counts)!={'batch':242,'pilot':6} and dict(batch_counts)!={'pilot':6,'batch':242}:raise ValueError('实际切换批次不是6+242')
    if len(targets)!=len(result['targetCodes']):raise ValueError('目标证券主ID重复')
    for code in targets:
        stock=records[code]
        if not stock.get('symbolHistory'):stock['symbolHistory']=[{'code':code,'validFrom':stock['listed_date'],'validToExclusive':stock.get('delisted_date'),'source':stock.get('metadata_source','security_master')}]
        history=stock['symbolHistory']
        if history[0]['validFrom']!=stock['listed_date'] or history[-1]['validToExclusive']!=stock.get('delisted_date'):raise ValueError('代码历史未覆盖生命周期：'+code)
        for i,row in enumerate(history):
            if row['validToExclusive'] and row['validFrom']>=row['validToExclusive']:raise ValueError('代码有效期为空或倒置：'+code)
            if i and history[i-1]['validToExclusive']!=row['validFrom']:raise ValueError('代码有效期存在重叠或空档：'+code)
    result.update(symbolEffectiveDatesComplete=True,historicalCodeMappingVerified=True,complete=bool(result.get('identityComplete')) and not result.get('unresolvedListingDates'),internalIdentityPolicy='证券主ID固定；symbolHistory按左闭右开有效期返回当日交易代码。来源供应商追溯使用新代码时仅作身份归并，保留原始来源代码，不将其当作历史委托代码。')
    return result,{'bseAliases':sum(batch_counts.values()),'pilotAliases':batch_counts['pilot'],'batchAliases':batch_counts['batch'],'allAliases':len(result['aliases']),'missingEffectiveDates':0,'targetStocks':len(targets),'duplicateIdentities':0,'overlaps':0,'gaps':0}

def canonical_code(master,symbol):
    mapping={a['oldCode']:a['newCode'] for a in master['aliases']}
    code=mapping.get(symbol,symbol)
    if code not in master['targetCodes']:raise ValueError('不属于目标证券：'+symbol)
    return code

def symbol_at(master,symbol,session):
    date.fromisoformat(session);code=canonical_code(master,symbol);stock=next(row for row in master['records'] if row['code']==code)
    rows=[r for r in stock.get('symbolHistory',[]) if r['validFrom']<=session and (r['validToExclusive'] is None or session<r['validToExclusive'])]
    if len(rows)!=1:raise ValueError('该日无唯一有效交易代码：'+code+' '+session)
    return rows[0]['code']

def run():
    evidence=load_evidence(BASE/'sources');master=read(BASE/'security-master.json');updated,audit=apply_verified_history(master,evidence)
    updated['symbolHistoryVerifiedAt']=datetime.now(timezone.utc).isoformat()
    atomic(BASE/'security-master.json',updated)
    atomic(BASE/'symbol-history-date-verification.json',{'schema':'annual-symbol-history-dates.v1','verifiedAt':updated['symbolHistoryVerifiedAt'],'status':'dates_verified_linkage_audit_pending','audit':audit,'evidence':evidence,'canRunBacktest':False})
    policy=read(BASE/'policy.json');policy['masterSummary'].update(unresolvedSymbolEffectiveDates=0,verifiedSymbolMappings=len(updated['aliases']))
    policy['stages'][0].update(status='in_progress',detail='249组更码生效日期已核实并写入，正在检查原始行情衔接。')
    atomic(BASE/'policy.json',policy)
    print(json.dumps({'audit':audit,'pilotDate':evidence['pilotDate'],'batchDate':evidence['batchDate'],'pilotMap':evidence['pilotMap']},ensure_ascii=True),flush=True)
if __name__=='__main__':run()