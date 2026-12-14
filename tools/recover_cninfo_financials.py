"""只向缺失字段追加原件证据。原始表和补证分开留存，跨版本分歧不作自动裁决。"""
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from collections import Counter
import gzip
import hashlib
import json
import math

from cache_cninfo_statement_pages import ROOT, STORE, AUDIT, DOWNLOAD, read, page_path, sha256, atomic
from parse_cninfo_consolidated import TABLES, SUPPLEMENT, REQUIRED, reports, SCALES
from cninfo_balance_evidence import reparse, highlights, ownership_profit, verify_profit_row
import cninfo_finance_layout as finance
import cninfo_flow_statement_layout as flows
import cninfo_revenue_evidence as revenue

OUT=STORE/'financial-recovery.json'
REVIEW=AUDIT/'financial-recovery'
TOOLS=['parse_cninfo_consolidated.py','recover_cninfo_financials.py','cninfo_balance_evidence.py',
       'cninfo_finance_layout.py','cninfo_flow_statement_layout.py','cninfo_revenue_evidence.py']


def versions():
    return {f:sha256(Path(__file__).with_name(f)) for f in TOOLS}


def recover_fields(pages,period,code,old):
    orig=old['items']
    prohibited=set(old['conflicts'])
    pending={}
    disputed={}
    no_item={}
    def consider(group,new):
        for key,item in new.items():
            if key in orig or key not in REQUIRED or key in prohibited:
                continue
            v=item['value']
            if not isinstance(v,(int,float)) or not math.isfinite(v):
                raise ValueError('报表值无效')
            if key in ['total_assets','operating_cost','total_revenue'] and v<0:
                continue
            if key in pending:
                if abs(pending[key]['value']-v)>.01:
                    disputed[key]=[pending.pop(key),item]
                    prohibited.add(key)
                continue
            if key not in disputed:
                pending[key]=dict(item,recoveryMethod=group)

    consider('normalized_header',reparse(pages,period,orig))
    if code in finance.FINANCIAL:
        consider('financial_statement',finance.recover(pages,period,code,orig))
    else:
        consider('flow_statement',flows.recover(pages,period,code,orig))
    if {'total_assets','parent_equity'}-orig.keys():
        consider('period_end_summary',highlights(pages,period,orig))
    if 'total_net_profit' not in orig and code not in finance.FINANCIAL:
        ownership=ownership_profit(pages,period,orig) or verify_profit_row(pages,orig)
        if ownership and 'total_net_profit' not in disputed:
            prohibited.discard('total_net_profit')
            consider('attribution_reconciled',ownership)
    current=orig|pending
    if code not in finance.FINANCIAL and {'total_revenue','operating_revenue'}-current.keys():
        evidence=revenue.recover(pages,period,code,current)
        for key,item in evidence.items():
            if item.get('method')=='single_consolidated_revenue_before_cost':
                # 仅非金融企业，利润表首项是唯一收入、直接进入减营业成本，
                # 再要求本期主要会计数据给出同金额同单位，标记为汇总推导候选。
                proof=revenue.summary_match(pages,item['value'],item['unit'],period)
                if proof and proof['page']!=item['page'] and key=='total_revenue':
                    consider('sole_income_crosschecked',{key:dict(item,summary=proof,derivedFrom=['operating_revenue'])})
                else:
                    no_item[key]={**item,'reason':'single_revenue_needs_confirmation'}
            else:
                consider('revenue_disclosure',{key:item})
    current=orig|pending
    for a,b,c in [('total_assets','total_liabilities','total_equity'),('total_equity','parent_equity','minority_equity'),
                  ('total_net_profit','parent_net_profit','minority_profit')]:
        if {a,b,c}<=current.keys() and {a,b,c}&pending.keys():
            tolerance=max(.03,2*max(SCALES.get(current[k]['unit'],1) for k in [a,b,c]))
            if abs(current[a]['value']-current[b]['value']-current[c]['value'])>tolerance:
                for k in {a,b,c}&pending.keys():
                    disputed[k]=[pending.pop(k)]
    if code in finance.FINANCIAL:
        no_item.update(finance.not_applicable(pages,period,code,orig|pending))
    return pending,disputed,no_item


def process(job):
    code,period,v=job
    path=TABLES/code/(v['announcementId']+'.json')
    buffer=path.read_bytes()
    table=json.loads(buffer)
    if (table['pdfSha256'],table['code'],table['period'])!=(v['sha256'],code,period):
        raise ValueError('原表与清单不匹配')
    if set(REQUIRED)<=table['items'].keys():
        return None
    with gzip.open(page_path(v),'rt',encoding='utf8') as stream:
        payload=json.load(stream)
    if payload['pdfSha256']!=v['sha256']:
        raise ValueError('报表页来源冲突')
    items,disputed,not_shown=recover_fields(payload['pages'],period,code,table)
    if items or disputed or not_shown:
        return dict(code=code,period=period,announcementId=v['announcementId'],pdfSha256=v['sha256'],
                    tableSha256=hashlib.sha256(buffer).hexdigest(),items=items,disputed=disputed,notShown=not_shown)


def main():
    identities=versions()
    selected={(c,r['period']):r for f in [DOWNLOAD,SUPPLEMENT] for c,r in reports(read(f))}
    excluded={d['rejectId'] for d in read(SUPPLEMENT.with_name('versions.json'))['decisions']}
    jobs=[(c,p,v) for (c,p),r in selected.items() for v in [r,*r['alternateOriginals']] if v['announcementId'] not in excluded]
    methods,missing,fields=Counter(),Counter(),Counter()
    results={}
    with ProcessPoolExecutor(max_workers=6) as pool:
        for row in pool.map(process,jobs,chunksize=18):
            if row:
                results[row['code']+'-'+row['announcementId']]=row
                methods.update(x['recoveryMethod'] for x in row['items'].values())
                fields.update(row['items'].keys())
                missing.update(v['reason'] for v in row['notShown'].values())
    if identities!=versions():
        raise ValueError('解析器运行期间发生变化')
    stats=dict(checked=len(jobs),methods=methods,addedByField=fields,withheld=missing,
               disputed=sum(len(row['disputed']) for row in results.values()))
    atomic(OUT,dict(schema='cninfo-statement-recovery.v1',versions=identities,summary=stats,records=results))
    atomic(REVIEW/'recovery.json',dict(stats,sha256=sha256(OUT)))
    print(stats,flush=True)


if __name__=='__main__':
    main()

