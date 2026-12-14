"""逐字段核验首次披露原件、股本和单季派生。仅将原公告自身证据用于历史可用性判定。"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import date
import gzip
import hashlib
import json
import math
from pathlib import Path
import re
import sqlite3

from strategy_pool_history import ROOT, DATA, read, sha256
from cache_cninfo_statement_pages import DOWNLOAD, STORE, AUDIT, page_path, atomic
from parse_cninfo_consolidated import TABLES, SUPPLEMENT, REQUIRED, SCALES, reports
from recover_cninfo_financials import OUT as RECOVERY, versions
from financial_indicator_math import load_share_history, lookup_quarter_shares, INDICATOR_FIELDS

DIR = ROOT/'outputs/audits/finish16-20261214/pit'
RECOLLECT = ROOT/'outputs/audits/recollect-20261214'
SQL = RECOLLECT/'financial/candidates.sqlite'
RECHECK = RECOLLECT/'financial/result.json'
EXTRA = RECOLLECT/'structured/verified.json'
COVER = SUPPLEMENT.with_name('versions.json')
PDF_PROOF = DIR/'file-proof.json'


def require(ok, why):
    if not ok:
        raise ValueError(why)


def rel(path):
    return path.relative_to(ROOT).as_posix()


def source(path):
    return dict(file=rel(path),sha256=sha256(path))


def active_reports():
    selected={(c,r['period']):r for f in [DOWNLOAD,SUPPLEMENT] for c,r in reports(read(f))}
    require(len(selected)==7201,'财报期数不符')
    choices={(r['code'],r['period']):r for r in read(COVER)['decisions']}
    for key,r in selected.items():
        opts=[r]+r['alternateOriginals']
        if key in choices:
            decision=choices[key]
            require({v['announcementId']:v['sha256'] for v in opts}=={
                decision['keepId']:decision['keepSha256'],decision['rejectId']:decision['rejectSha256']},'封面决策身份冲突')
            opts=[o for o in opts if o['announcementId']==decision['keepId']]
        yield key,r,opts


def verify_pdf(job):
    (code,p),row=job
    f=ROOT/row['file']
    t=TABLES/code/(row['announcementId']+'.json')
    doc=source(f)
    require(doc['sha256']==row['sha256'],'原件指纹不符 '+str(f))
    with f.open('rb') as stream:
        require(stream.read(4)==b'%PDF','PDF文件头异常')
        stream.seek(max(0,f.stat().st_size-4096))
        require(b'%%EOF' in stream.read(),'PDF尾部未确认 '+str(f))
    return dict(**doc,code=code,period=p,announcementId=row['announcementId'],table=source(t),pages=source(page_path(row)))


def verify_files():
    jobs=[(key,v) for key,_,opts in active_reports() for v in opts]
    docs=[]
    with ThreadPoolExecutor(max_workers=5) as pool:
        for i,doc in enumerate(pool.map(verify_pdf,jobs),1):
            docs.append(doc)
            if i%1000==0:
                print('已核对原件及抽取缓存',i,flush=True)
    atomic(PDF_PROOF,dict(sources=list(map(source,[DOWNLOAD,SUPPLEMENT,COVER])),documents=docs))
    print('PDF与抽取缓存指纹复核',len(docs),sha256(PDF_PROOF),flush=True)


TRANS=str.maketrans('（），－–—−：','(),----:')
COUNTS={'current_comparison':2,'group_group_company_company':4,'group_company_group_company':4,
        'four_periods':4,'current_opening_previous':3}
NUM=re.compile(r'^(?:-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?|\((?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?\)|-)$')
NAMES={'total_assets':r'资产(?:总计|合计|总额)|总资产','parent_equity':r'归属.*权益|归属.*净资产',
       'total_revenue':r'营业总收入','operating_revenue':r'营业收入','operating_cost':r'营业成本',
       'total_net_profit':r'净利润','parent_net_profit':r'归属.*净利润|(?:母公司|本行|本公司)股东',
       'net_cash_operate':r'经营活动.*现金流','minority_equity':r'少数股东权益',
       'minority_profit':r'少数股东','total_equity':r'(?:股东|所有者)权益'}


def plain(text):
    return ''.join(text.translate(TRANS).split())


def close(a,b):
    return math.isclose(a,b,rel_tol=1e-12,abs_tol=0.001)


def validate_cell(field,cell,items,pages,period):
    value=cell['value']
    if not math.isfinite(value) or cell.get('unit') not in SCALES:
        return 'unit_or_value'
    if field=='total_revenue' and (cell.get('derivedFrom') or cell.get('recoveryMethod')=='sole_income_crosschecked'):
        return 'single_revenue_not_explicit_total'
    if cell.get('derivedFrom'):
        deps=cell['derivedFrom']
        if (field,tuple(deps),cell.get('operator')) not in (
                ('parent_equity',('total_equity','minority_equity'),'-'),
                ('parent_net_profit',('total_net_profit','minority_profit'),'-'),
                ('total_net_profit',('parent_net_profit','minority_profit'),'+')):
            return 'unconfirmed_derivation'
        vals=cell.get('inputs') or [items.get(k) for k in deps]
        if not all(vals) or any(x.get('derivedFrom') or validate_cell(k,x,items,pages,period) for k,x in zip(deps,vals)):
            return 'invalid_component'
        if not close(value,vals[0]['value']+(-1 if cell['operator']=='-' else 1)*vals[1]['value']):
            return 'failed_sum'
        return
    if cell.get('calculation'):
        return 'non_primary_calculation'
    if cell.get('method')=='period_end_growth_check':
        return 'summary_only'
    line=plain(cell.get('line',''))
    if not line or not re.search(NAMES[field],line):
        return 'nonmatching_caption'
    if field=='total_net_profit' and re.search('归属|持续经营|终止经营|扣除|少数股东',line):
        return 'net_profit_scope'
    if field in ('parent_net_profit','parent_equity') and '普通股股东' in line:
        return 'ordinary_holders_only'
    if cell.get('page') is None or str(cell['page']) not in pages:
        return 'page_absent'
    raw_page=pages[str(cell['page'])]
    if line not in plain(raw_page):
        return 'source_line_mismatch'
    if '合并' not in cell.get('sourceTitle',''):
        return 'scope_unverified'
    n=cell.get('columnCount',COUNTS.get(cell.get('order')))
    i=cell.get('cellIndex')
    if not n or i not in range(n) or i>2:
        return 'column_unverified'
    cells=cell['line'].translate(TRANS).split()[-n:]
    if len(cells)!=n or not all(NUM.fullmatch(t) for t in cells) or cells[i]=='-':
        return 'column_count'
    token=cells[i]
    raw=float(token.strip('()').replace(',',''))*(-1 if token.startswith('(') else 1)*SCALES[cell['unit']]
    if field=='operating_cost':
        if value<0 or (raw<0 and (len(cell.get('signedExpenses',[]))<2 or
                not all(plain(x) in plain(raw_page) for x in cell.get('signedExpenses',[])))):
            return 'cost_sign'
        raw=abs(raw)
    if not close(value,raw):
        return 'column_value'
    if field in ('total_assets','total_revenue','operating_revenue') and value<=0:
        return 'nonpositive_base'
    if field in ('total_assets','parent_equity','total_revenue','operating_revenue') and 0<abs(value)<10000:
        return 'small_note_or_unit'
    if field in ('total_net_profit','parent_net_profit','operating_cost','net_cash_operate') and 0<abs(value)<1000:
        return 'possible_note_column'
    if field in ('total_net_profit','parent_net_profit','operating_cost','net_cash_operate','total_revenue','operating_revenue') and period.endswith('Q3'):
        p=int(cell['page'])
        whole=plain(''.join(pages.get(str(j),'') for j in range(max(1,p-3),p+1)))
        if not re.search(r'年初[至到]|前(?:三季度|九个月)|(?:0?1)(?:月(?:1日)?)?[-至到]0?9月|止(?:九|9)个月|1月1日.*?9月30日',whole):
            return 'q3_no_cumulative_heading'
    return None


SUMMARY_NAMES={
    'parent_net_profit': r'归属(?:于)?(?:本行|银行|上市公司|本公司|母公司|公司|母公司所有者)(?:股东|所有者)?的?净利润',
    'total_net_profit': r'净利润',
    'operating_revenue':r'营业收入',
    'total_revenue':r'营业总收入',
    'net_cash_operate':r'经营活动产生的现金流量净额',
    'parent_equity':r'归属(?:于)?(?:本行|本公司|上市公司|母公司|银行)(?:所有者|股东)的?(?:净资产|股东权益|权益)',
    'total_assets':r'(?:总资产|资产总额|资产总计)',
}
SUMMARY_LABEL=re.compile('^(?:'+'|'.join(f'(?P<{k}>{v})' for k,v in SUMMARY_NAMES.items())+
                         r')(?:\((?:单位:)?(?:人民币)?(?:百万元|元|千元|万元)\))?$')


def summary_cells(pages,period):
    """读取公告首页主要会计数据。只接受明确本年、本期的项目及可复算的跨期增减。"""
    y=int(period[:4])
    candidates=defaultdict(list)
    for p,text in pages.items():
        if int(p)>35 or not re.search(r'归属|营业收入|总资产|净利润',text):
            continue
        compact=plain(text)
        if not re.search(r'主要会计|主要财务|会计数据|经营业绩|财务摘要|主要经营指标|财务概要|财务数据|经营成果',compact):
            continue
        lines=[line.strip().translate(TRANS).replace('％','%') for line in text.splitlines() if line.strip()]
        for j,line in enumerate(lines):
            if not re.search('营业|净利润|总资产|权益|净资产|净额|资产总额',line):
                continue
            parts=line.split()
            k=len(parts)
            while k>0 and (NUM.fullmatch(parts[k-1].rstrip('%')) or parts[k-1]=='不适用'):
                k-=1
            tokens=parts[k:]
            if len(tokens) not in (3,4):
                continue
            label=''.join(parts[:k])
            hit=SUMMARY_LABEL.fullmatch(label)
            if j>0:
                split=SUMMARY_LABEL.fullmatch(plain(lines[j-1])+label)
                if split:
                    hit=split
                    line=lines[j-1]+' '+line
                elif label.startswith('净利润') and re.search('扣除|非经常|归属|损益',lines[j-1]) and not re.search(r'\d$',lines[j-1]):
                    continue
            if not hit:
                continue
            key=hit.lastgroup
            header=plain(''.join(lines[max(0,j-26):j]))[-680:]
            units=set(re.findall(r'(?:单位:(?:人民币)?|\(人民币)(百万元|元|千元|万元)',header))
            embedded=re.search(r'\((?:单位:)?(?:人民币)?(百万元|元|千元|万元)\)',label)
            if embedded:
                units={embedded[1]}
            if len(units)!=1 or re.search('调整后|调整前|重述|母公司报表|母公司口径|扣除非经常性损益后归属于[^ ]*?$',header[-16:]):
                continue
            unit=units.pop()
            balance=key in ('total_assets','parent_equity')
            def number(x):
                return float(x.rstrip('%').strip('()').replace(',',''))*(-1 if x.startswith('(') else 1)
            def repeated(cell):
                return sum(plain(t).count(cell) for t in pages.values())>=2 and ',' in cell
            if balance:
                dates=re.search(rf'本报告期末上年度末|{y}年(?:末|12月31日|[369]月3[01]日){y-1}年(?:末|12月31日)',header)
            else:
                dates=re.search(rf'本报告期(?:\(1-6月\))?上年同期|{y}年(?:度|1-6月)?{y-1}年',header)
                if period.endswith('Q3'):
                    q3order=re.search(rf'(?:本报告期|{y}年7-9月).{{0,24}}上年同期增减.{{0,16}}(?:年初至报告期末|{y}年1-9月).{{0,18}}上年同期增减',header)
                    if (q3order and len(tokens)==4 and tokens[2] not in ('不适用','-') and '%' not in tokens[2]
                            and repeated(tokens[2]) and key in ('parent_net_profit','total_net_profit','net_cash_operate')):
                        candidates[key].append(dict(page=int(p),line=line,unit=unit,header=q3order[0],
                           value=number(tokens[2])*SCALES[unit],cellIndex=2,method='explicit_ytd_plus_repeated_amount'))
                    continue
            if not dates:
                continue
            if (not balance and len(tokens)==3 and re.search(rf'{y}年(?:度|1-6月)?{y-1}年(?:度|1-6月)?{y-2}年',header)
                   and repeated(tokens[0]) and key in ('parent_net_profit','total_net_profit','net_cash_operate')):
                candidates[key].append(dict(page=int(p),line=line,unit=unit,header=header[dates.start():][:220],
                    value=number(tokens[0])*SCALES[unit],cellIndex=0,method='three_period_exact_order_plus_repeated_amount'))
                continue
            if not re.search('增减|增幅|变动|变化',header[dates.start():]):
                continue
            if any(t in ['不适用','-'] for t in tokens[:3]) or '%' in ''.join(tokens[:2]):
                continue
            a,b,rate=map(number,tokens[:3])
            if not b or abs((a-b)/abs(b)*100-rate)>.055 or abs(a)*SCALES[unit]<1000:
                continue
            candidates[key].append(dict(page=int(p),line=line,unit=unit,header=header[dates.start():][:220],
                                        value=a*SCALES[unit],growthRate=rate,priorInSummary=b*SCALES[unit],
                                        method='same_report_growth_checked_highlight'))
    return {k:v[0] for k,v in candidates.items() if len({item['value'] for item in v})==1}


def read_document(job):
    doc,ref,base,extra,published=job
    code,p,aid=doc['code'],doc['period'],doc['announcementId']
    raw=(ROOT/doc['table']['file']).read_bytes()
    require(hashlib.sha256(raw).hexdigest()==doc['table']['sha256']==ref['tableSha256'],'抽取表指纹改变')
    table=json.loads(raw)
    require((table['code'],table['period'],table['announcementId'],table['pdfSha256'])==(code,p,aid,doc['sha256'])
            and ref['sha256']==doc['sha256'],'抽取表来源冲突')
    compressed=(ROOT/doc['pages']['file']).read_bytes()
    require(hashlib.sha256(compressed).hexdigest()==doc['pages']['sha256'],'缓存改变')
    data=json.loads(gzip.decompress(compressed))
    require(data['pdfSha256']==doc['sha256'],'页面来源冲突')
    items=table['items']
    bad={}
    if base:
        require(base['tableSha256']==ref['tableSha256'] and base['pdfSha256']==ref['sha256'],'补证来源冲突')
        items.update(base['items'])
        bad.update(dict.fromkeys(base['disputed'],'recovery_conflict'))
        bad.update({k:r['reason'] for k,r in base['notShown'].items()})
    if extra:
        require(extra['publishedDate']==published and extra['pdfSha256']==ref['sha256']
                and extra['announcementId']==aid,'复采披露身份冲突')
        f=EXTRA.parent/extra['source']['file']
        require(sha256(f)==extra['source']['sha256'],'复采来源指纹冲突')
        items.update(extra['items'])
    for field in set(REQUIRED)&items.keys():
        if field in table['conflicts']:
            bad[field]='base_conflict'
            continue
        issue=validate_cell(field,items[field],items,data['pages'],p)
        if issue:
            bad[field]=issue
    for a,b,c in [('total_assets','total_liabilities','total_equity'),('total_net_profit','parent_net_profit','minority_profit'),
                  ('total_equity','parent_equity','minority_equity')]:
        if {a,b,c}<=items.keys():
            vals=[items[x]['value'] for x in (a,b,c)]
            if abs(vals[0]-vals[1]-vals[2])>max(.03,2*max(SCALES[items[x]['unit']] for x in (a,b,c))):
                for k in {a,b,c}&set(REQUIRED):
                    bad[k]='statement_identity'
    summary=summary_cells(data['pages'],p)
    return (code,p,aid),items,bad,summary


def fiscal(period,k):
    y,q=divmod(int(period[:4])*4+int(period[-1])-1-k,4)
    return f'{y}Q{q+1}'


def dependencies(p):
    flows=[0] if p.endswith('Q1') else [0,1]
    both=flows+[i+4 for i in flows]
    return {
        'eps':[(i,'parent_net_profit') for i in flows]+[(0,'quarter_end_shares')],
        'roe':[(i,'parent_net_profit') for i in flows]+[(0,'parent_equity'),(1,'parent_equity')],
        'roa':[(i,'total_net_profit') for i in flows]+[(0,'total_assets'),(1,'total_assets')],
        'gross_profit_margin':[(i,k) for i in flows for k in ('operating_revenue','operating_cost')],
        'net_profit_margin':[(i,k) for i in flows for k in ('operating_revenue','total_net_profit')],
        'ocf_to_revenue':[(i,k) for i in flows for k in ('operating_revenue','net_cash_operate')],
        'inc_total_revenue_year_on_year':[(i,'total_revenue') for i in both],
        'inc_net_profit_year_on_year':[(i,'total_net_profit') for i in both]}


def independent_math(name,vals):
    def flow(k,i=0):
        return vals[i,k]-vals.get((i+1,k),0)
    if name=='eps':
        return flow('parent_net_profit')/vals[0,'quarter_end_shares']
    if name in ('roe','roa'):
        denominator,numerator=('parent_equity','parent_net_profit') if name=='roe' else ('total_assets','total_net_profit')
        avg=(vals[0,denominator]+vals[1,denominator])/2
        if avg<=0:
            return
        return flow(numerator)/avg*100
    if name.startswith('inc_'):
        key='total_revenue' if name=='inc_total_revenue_year_on_year' else 'total_net_profit'
        old,new=flow(key,4),flow(key)
        if not old or (key=='total_revenue' and (old<0 or new<0)):
            return
        return (new-old)/abs(old)*100
    sales=flow('operating_revenue')
    if sales<=0:
        return
    if name=='gross_profit_margin':
        cost=flow('operating_cost')
        if cost<0:
            return
        return (sales-cost)/sales*100
    return flow('net_cash_operate' if name=='ocf_to_revenue' else 'total_net_profit')/sales*100


def audit():
    proof=read(PDF_PROOF)
    docs={(r['code'],r['period'],r['announcementId']):r for r in proof['documents']}
    require(proof['sources']==list(map(source,[DOWNLOAD,SUPPLEMENT,COVER])),'清单改变')
    results=read(RECHECK)
    require(results['sha256']==sha256(SQL) and results['recollectionSha256']==sha256(EXTRA),'复采库改变')
    matched=read(RECOLLECT/'cninfo/summary.json')
    require(matched['securities']==369 and not matched['failures'] and not matched['counts']['changedDocumentMetadata']
            and not matched['counts']['missingAfterSupplementCheck'],'公告在线身份未核实')
    status=read(AUDIT/'financial-status.json')
    require(status['recoverySha256']==sha256(RECOVERY),'补证版本变化')
    require(status['sha256']==results['originalSha256'] and status['mathSha256']==sha256(Path(__file__).with_name('financial_indicator_math.py')),
            '原库或口径改变')
    for label,path in [('sourceSha256',DOWNLOAD),('supplementalSha256',SUPPLEMENT),('coverSha256',COVER)]:
        require(status[label]==sha256(path),'来源清单身份改变 '+label)
    recovery=read(RECOVERY)
    require(recovery['versions']==versions(),'补证脚本变化')
    extras={(r['code'],r['period']):r for r in read(EXTRA)['reports']}
    db=sqlite3.connect(SQL.as_uri()+'?mode=ro',uri=True)
    require(db.execute('PRAGMA integrity_check').fetchone()[0]=='ok','复采库损坏')
    rows={}
    for c,p,d,meta,*v in db.execute('SELECT * FROM quarter'):
        src=json.loads(meta)
        require(src['period']==p and src['publishedDate']==d,'时点不符')
        rows[c,p]=dict(code=c,period=p,publishedDate=d,raw=src,candidates=dict(zip(INDICATOR_FIELDS,v,strict=True)),
                       sources=src['sources'],excludedFields={})
    member_map=read(DATA/'memberships/000300.json')['memberships']
    require(len(rows)==7201,'缺失候选期')
    jobs=[]
    for (c,p),r,opts in active_reports():
        row=rows[c,p]
        day=row['publishedDate']
        require(day==r['publishedDate'] and date.fromisoformat(day)>date.fromisoformat(
                p[:4]+('-03-31','-06-30','-09-30','-12-31')[int(p[-1])-1]),'报告发布日期异常')
        require([v['announcementId'] for v in opts]==[v['announcementId'] for v in row['sources']],'多版本决策变化')
        for v,ref in zip(opts,row['sources']):
            aid=v['announcementId']
            require(not re.search('取消|更新后|修订|更正|补充',v['title']),'版本非首次 '+aid)
            require(v['sha256']==ref['sha256'],'PDF来源变化')
            ref.update(file=v['file'],url=v['source'])
            jobs.append((docs[c,p,aid],ref,recovery['records'].get(c+'-'+aid),extras.get((c,p)),day))
    hist=load_share_history(DATA)
    print('开始逐份追溯',len(jobs),flush=True)
    report_items={}
    with ThreadPoolExecutor(max_workers=6) as pool:
        for i,(identity,items,issues,summary) in enumerate(pool.map(read_document,jobs),1):
            report_items[identity]=(items,issues,summary)
            if i%1000==0:
                print('已核单元格来源',i,flush=True)
    reason_counts=Counter()
    additional=Counter()
    for (c,p),row in rows.items():
        raw=row['raw']
        bad=row['excludedFields']
        shares=lookup_quarter_shares(hist,c,p,row['publishedDate'])
        if not shares or shares['quarter_end_shares']!=raw.get('quarter_end_shares') or shares['quarter_share_source']!=raw.get('quarter_share_source'):
            bad['quarter_end_shares']='share_evidence_conflict'
        else:
            row['shareSource']=shares['quarter_share_source']
        for ref in row['sources']:
            fields,issues,summary=report_items[c,p,ref['announcementId']]
            for k in REQUIRED:
                if k in issues:
                    bad[k]=issues[k]
                elif k not in fields:
                    bad[k]='not_verified_in_report'
                elif k not in raw or not close(fields[k]['value'],raw[k]):
                    bad[k]='version_or_value_conflict'
            if len(row['sources'])==1:
                for k,v in summary.items():
                    if k in raw:
                        if abs(raw[k]-v['value'])>max(.03,SCALES[v['unit']]):
                            bad[k]='intra_report_highlight_conflict'
                        elif bad.get(k)=='summary_only':
                            del bad[k]
                            row.setdefault('additionalEvidence',{})[k]=v
                            additional[k]+=1
                    elif bad.get(k)=='not_verified_in_report':
                        raw[k]=v['value']
                        del bad[k]
                        row.setdefault('additionalEvidence',{})[k]=v
                        additional[k]+=1
        for k in REQUIRED:
            if k not in raw and k not in bad:
                bad[k]='not_extracted'
        if all(k in raw for k in ('total_revenue','operating_revenue')) and raw['total_revenue']<raw['operating_revenue']-.01:
            bad['total_revenue']='inconsistent_income_components'
        if all(k in raw for k in ('total_assets','parent_equity')) and raw['total_assets']<raw['parent_equity']:
            bad['parent_equity']=bad['total_assets']='assets_below_equity'
        reason_counts.update(bad.values())
    indicators=Counter()
    summary=Counter()
    kinds=Counter()
    same_day=Counter(previousOnSameDay=0,previousPublishedLater=0)
    for (c,p),row in rows.items():
        values,reasons={},{}
        row['missingKind']={}
        prev=rows.get((c,fiscal(p,1)))
        if prev:
            if prev['publishedDate']==row['publishedDate']:
                same_day['previousOnSameDay']+=1
                row['simultaneousPrevious']=prev['period']
            elif prev['publishedDate']>row['publishedDate']:
                same_day['previousPublishedLater']+=1
        for name,needs in dependencies(p).items():
            vals={}
            faults=[]
            for i,k in needs:
                other=fiscal(p,i)
                lookup=rows.get((c,other))
                if not lookup:
                    faults.append(f'{other}.{k}.absent_period')
                elif lookup['publishedDate']>row['publishedDate']:
                    faults.append(f'{other}.{k}.not_yet_published')
                elif k in lookup['excludedFields']:
                    faults.append(other+'.'+k+'.'+lookup['excludedFields'][k])
                else:
                    vals[i,k]=lookup['raw'][k]
            existing=row['candidates'][name]
            if not faults:
                result=independent_math(name,vals)
                if result is None or not math.isfinite(result):
                    faults.append('undefined_denominator_or_invalid_quarter_flow')
                elif existing is None and any(k in rows[c,fiscal(p,i)].get('additionalEvidence',{}) for i,k in needs):
                    existing=result
                    summary['restoredByOriginalHighlight']+=1
                elif existing is None or not close(result,existing):
                    faults.append('indicator_recalculation_mismatch')
            values[name]=None if faults else existing
            if faults:
                reasons[name]='|'.join(faults)
                kind='insufficient_evidence'
                if all('financial_statement_not_separately_presented' in x for x in faults):
                    kind='source_not_separately_presented'
                elif any('absent_period' in x for x in faults):
                    kind='missing_period'
                elif faults==['undefined_denominator_or_invalid_quarter_flow']:
                    kind='undefined_ratio_or_invalid_flow'
                row['missingKind'][name]=kind
                kinds[kind]+=1
                summary['screenedExisting' if existing is not None else 'alreadyMissing']+=1
            else:
                indicators[name]+=1
        row.update(values=values,reasons=reasons)
    coverage=Counter()
    seen=defaultdict(set)
    by_code=defaultdict(list)
    for (c,p),row in rows.items():
        by_code[c].append((row['publishedDate'],p))
    for periods in by_code.values():
        periods.sort()
    selected_by_code={}
    for c,periods in by_code.items():
        seq=[]
        newest=''
        for day,p in periods:
            newest=max(newest,p)
            seq.append((day,newest))
        selected_by_code[c]=seq
    from bisect import bisect_left
    for d,c,p in db.execute('SELECT date,code,period FROM memberDay'):
        seq=selected_by_code[c]
        pos=bisect_left(seq,(d,))-1
        require(p==(seq[pos][1] if pos>=0 else None),'候选不符可见的最近一期 '+d+c)
        seen[d].add(c)
        if p:
            require(rows[c,p]['publishedDate']<d,'出现提前披露')
            coverage[sum(v is not None for v in rows[c,p]['values'].values())]+=1
        else:
            coverage[0]+=1
    db.close()
    require(sum(coverage.values())==218100,'成员数量错误')
    require(len(seen)==727 and all(len(v)==300 and v==set(member_map[day]) for day,v in seen.items()),'历史成员不符')
    for row in rows.values():
        row.pop('raw')
        row.pop('candidates')
    stats=dict(quarters=len(rows),documents=len(docs),memberDays=sum(coverage.values()),availableByIndicator=indicators,
               availableCells=sum(indicators.values()),excluded=summary,excludedRawFields=reason_counts,missingKind=kinds,
               sameReportHighlights=additional,disclosureOrder=same_day,
               memberDaysByIndicatorCount=coverage)
    files=[SQL,RECHECK,EXTRA,RECOVERY,DOWNLOAD,SUPPLEMENT,COVER,PDF_PROOF,RECOLLECT/'cninfo/summary.json',DATA/'memberships/000300.json',
           SUPPLEMENT.with_name('quarter-shares.json'),DATA/'financial-equity-batches.json',
           AUDIT/'financial-defs/indicator-definitions.json',Path(__file__).resolve(),Path(__file__).with_name('financial_indicator_math.py')]
    result=dict(schema='mquant-original-financial-screen.v1',stats=stats,sourceFiles=[source(f) for f in files],
                fieldDependencies={f'Q{i}':dependencies(f'2024Q{i}') for i in range(1,5)},
                timing='publishedDate strictly before decisionDate',laterComparisonUsedToFilter=False,
                vendorEqualityClaimed=False,backtestExecuted=False,rows=list(rows.values()))
    atomic(DIR/'evidence.json',result)
    print(json.dumps(stats,ensure_ascii=False),flush=True)


if __name__=='__main__':
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--files-only',action='store_true')
    cli.add_argument('--reuse-file-proof',action='store_true')
    args=cli.parse_args()
    DIR.mkdir(parents=True,exist_ok=True)
    if not args.reuse_file_proof:
        verify_files()
    if not args.files_only:
        audit()
