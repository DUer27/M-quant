"""按发行人代码变更公告合并同一证券；代码退出不得当作证券退市。"""
from pathlib import Path
from copy import deepcopy
from datetime import date
import json,re
from annual_alternate_sources import BASE,atomic

def merge_identity(master,old,new,effective,source,before,after):
    result=deepcopy(master);records={r['code']:r for r in result['records']}
    if old not in records or new not in records:raise ValueError('缺少新旧证券记录')
    if records[old]['exchange']!=records[new]['exchange']:raise ValueError('跨交易所转板不能按普通更码合并')
    date.fromisoformat(effective)
    alias={'oldCode':old,'newCode':new,'effectiveDate':effective,'source':source,'exchange':records[new]['exchange'],'beforeName':before,'afterName':after,'kind':'same_security_symbol_change'}
    records[old].update(isAlias=True,canonicalCode=new,symbolValidTo=effective,sourceReportedOutDate=records[old].get('sourceReportedOutDate',records[old].get('delisted_date')),delisted_date=None,status='renamed_alias')
    records[new]['historicalCodes']=list(dict.fromkeys(records[new].get('historicalCodes',[])+records[old].get('historicalCodes',[])+[old,new]))
    records[new]['symbolHistory']=[{'code':old,'validFrom':records[old]['listed_date'],'validToExclusive':effective},{'code':new,'validFrom':effective,'validToExclusive':None}]
    evidence={'source':source,'kind':'issuer_symbol_change','effectiveDate':effective,'sameSecurity':True}
    if evidence not in records[new]['evidence']:records[new]['evidence'].append(evidence)
    result['aliases']=[a for a in result['aliases'] if a['oldCode']!=old]+[alias]
    result['targetCodes']=sorted(c for c in set(result['targetCodes'])|{new} if c!=old)
    result['identityCorrections']=[x for x in result.get('identityCorrections',[]) if x.get('oldCode')!=old]+[{'oldCode':old,'canonicalCode':new,'effectiveDate':effective,'reason':'发行人明确上市主体存续，股份及权利义务平移；旧代码退出不是另一只证券退市','source':source}]
    return result

def run():
    evidence=json.loads((BASE/'sources/chengfei-ann-content.json').read_text(encoding='utf-8'))
    text=evidence['data']['data']['notice_content']
    match=re.search(r'股票自\s*(\d{4})\s*年\s*(\d+)\s*月\s*(\d+)\s*日开市起',text)
    if not match or '300114' not in text or '302132' not in text or '上市主体没有发生实质变化' not in re.sub(r'\s+','',text):raise ValueError('代码变更身份或日期证据不足')
    effective=f'{int(match[1]):04}-{int(match[2]):02}-{int(match[3]):02}'
    source='https://static.cninfo.com.cn/finalpage/2025-02-15/1222544408.PDF'
    master=json.loads((BASE/'security-master.json').read_text(encoding='utf-8-sig'))
    result=merge_identity(master,'300114','302132',effective,source,'中航电测','中航成飞')
    atomic(BASE/'security-master.json',result)
    policy=json.loads((BASE/'policy.json').read_text(encoding='utf-8-sig'))
    policy['masterSummary'].update(targetStocks=len(result['targetCodes']),aliases=len(result['aliases']),identityCorrections=len(result['identityCorrections']))
    atomic(BASE/'policy.json',policy)
    print(json.dumps({'targetStocks':len(result['targetCodes']),'oldCode':'300114','canonicalCode':'302132','effectiveDate':effective,'aliases':len(result['aliases'])},ensure_ascii=True))
if __name__=='__main__':run()