"""同一份首发报告内，复核表头、会计恒等式及当期主要会计数据。"""
import re
from collections import defaultdict

from parse_cninfo_consolidated import SCALES, REQUIRED, compact, parse

N = r'-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?'
CELL = re.compile(N + r'%?')
U = r'百万元|千元|万元|元'
UNITS = re.compile(r'(?:单位(?:为)?[:：]?(?:人民币)?|人民币(?=百万|千|万))('+U+r')')
LABEL = re.compile(r'^(总资产|资产总额|归属于(?:上市公司|母公司|本公司|本行)股东的?(?:所有者权益|净资产|股东权益|权益))(?:\((?:人民币)?('+U+r')\))?$')


def norm_pages(pages):
    out={}
    declared=None
    for p,t in pages.items():
        t=t.replace('．','.').replace('﹕',':')
        t=re.sub(r'(?m)^(?:未经审计|审计后)(.{0,8}表)',r'\1',t)
        t=re.sub(r'(?m)^(合并.{0,7}表)[（(](?:续[一二三四]|续表)[）)]\s*$',r'\1（续）\n',t)
        unit_match=re.search(r'财务报表及附注的单位为[:：]\s*(?:人民币)?('+U+r')',t)
        if unit_match:
            declared=(int(p),unit_match[1])
        t=re.sub(r'((?:财务报表及附注|财务报表)的单位为)(?=[：:])','单位',t)
        if declared and 0<=int(p)-declared[0]<=12:
            m=re.search(r'(?m)^(?:\d+[、.])?合并(?:利润表|现金流量表|资产负债表)\s*$',t)
            if m and '单位' not in t[m.end():m.end()+175] and '人民币' not in t[m.end():m.end()+175]:
                t=t[:m.end()]+'\n单位：'+declared[1]+'\n'+t[m.end():]
        t=re.sub(r'人民币[ \t]+人民币\s*\n(百万元|千元|万元|元)[ \t]+\1',r'人民币\1 人民币\1',t)
        out[p]=t
    return out


def reparse(pages, period, items):
    # 明确单位、日期、合并表边界后，重用原有解析和合计核对。
    result=parse(norm_pages(pages),period)['items']
    additions={}
    groups=[('total_assets','total_liabilities','total_equity','parent_equity'),
            ('total_net_profit','parent_net_profit','operating_revenue','total_revenue','operating_cost'),
            ('net_cash_operate',)]
    for group in groups:
        if any(abs(items[f]['value']-result[f]['value'])>.02 for f in group if f in result and f in items):
            continue
        for f in group:
            if f in REQUIRED and f in result and f not in items:
                evidence=result[f]
                # 单体财务表若紧随合并续表，须避免延用合并列头。
                if '续' in evidence.get('sourceTitle','') and f in ('operating_revenue','operating_cost','total_revenue'):
                    continue
                if 'derivedFrom' in evidence:
                    evidence={**evidence,'inputs':[result[k] for k in evidence['derivedFrom']]}
                additions[f]=evidence
    return additions


def rows_of_metrics(lines):
    for pos,row in enumerate(lines):
        if not re.match('^(总资产|资产总额|归属于)',compact(row)):
            continue
        parts=[]
        for line in lines[pos:pos+4]:
            parts+=line.split()
            if sum(bool(CELL.fullmatch(x)) for x in parts)>=3:
                break
        n=next((i for i,x in enumerate(parts) if CELL.fullmatch(x)),len(parts))
        label=LABEL.fullmatch(compact(''.join(parts[:n])))
        if not label or len(parts)-n<3:
            continue
        cells=parts[n:]
        if '%' in cells[0] or not CELL.fullmatch(cells[1]) or '%' in cells[1]:
            continue
        context=compact(''.join(lines[max(0,pos-25):pos]))
        units=UNITS.findall(context)
        unit=label[2] or (units[-1] if units else None)
        if not unit:
            continue
        # 增幅须能由当期与可识别的比较列复算，含会计调整前后顺序。
        current=float(cells[0].replace(',',''))
        if current<=0:
            continue
        verified=False
        for k in (2,3):
            if len(cells)<=k or not CELL.fullmatch(cells[k]) or ',' in cells[k]:
                continue
            if k==3 and ('调整前' not in context or '调整后' not in context):
                continue
            delta=cells[k].rstrip('%')
            precision=len(delta.split('.')[1]) if '.' in delta else 0
            if precision==0 and not cells[k].endswith('%'):
                continue
            for old in cells[1:k]:
                if not CELL.fullmatch(old) or '%' in old:
                    continue
                prior=float(old.replace(',',''))
                if prior>0 and abs((current/prior-1)*100-float(delta))<=.51*10**-precision+100/prior:
                    verified=True
                    break
            if verified:
                break
        if verified:
            key='total_assets' if label[1] in ('总资产','资产总额') else 'parent_equity'
            yield key,dict(value=round(current*SCALES[unit],3),unit=unit,line=' '.join(parts),
                           growthCheck=float(delta),comparisonCell=old,header=context[-220:])


def highlights(pages, period, items):
    values=defaultdict(list)
    for pn,t in pages.items():
        if int(pn)>25:
            break
        text=compact(t)
        if '总资产' not in text and '资产总额' not in text:
            continue
        if re.search(r'国际财务报告准则|国际会计|香港财务报告准则|母公司资产负债表|单体报表|美元|港币|境外会计准则',text):
            continue
        y=period[:4]
        if not re.search(r'主要会计数据|主要财务数据|每股收益|主要财务指标|主要经营数据',text):
            continue
        labels=r'(?:本?报告期末|本期末|'+y+r'年末|'+y+r'年0?'+str(int(period[-1])*3)+r'月(?:30|31)日).{0,45}?(?:上年(?:度)?(?:期)?末|'+str(int(y)-1)+r'年)'
        lines=[l.strip() for l in t.splitlines() if l.strip()]
        candidates=list(rows_of_metrics(lines))
        entries=dict(candidates)
        if len(candidates)!=2:
            continue
        if set(entries)!={'total_assets','parent_equity'}:
            continue
        if not re.search(labels,entries['total_assets']['header']):
            continue
        if entries['total_assets']['value']<entries['parent_equity']['value']:
            continue
        if any(k in items and abs(items[k]['value']-v['value'])>.51*SCALES[v['unit']] for k,v in entries.items()):
            continue
        for key,v in entries.items():
            if key not in items:
                values[key].append(dict(v,page=int(pn),sourceTitle='主要会计数据',method='period_end_growth_check'))
    return {k:vs[0] for k,vs in values.items() if len(set(v['value'] for v in vs))==1}


def ownership_profit(pages, period, items):
    """少数合并表将利润分成母公司股东、其他权益工具持有者、少数股东三项。"""
    anchor=items.get('total_revenue',{})
    if anchor.get('order')!='current_comparison' or anchor.get('unit') not in SCALES:
        return {}
    start=anchor['page']
    scope=[]
    for p in range(start,start+4):
        for raw in pages.get(str(p),'').splitlines():
            line=compact(raw)
            if not scope and line!=compact(anchor['line']):
                continue
            if '母公司利润表' in line or '其他综合收益的税后净额' in line:
                break
            scope.append((p,raw))
        else:
            continue
        break
    if not scope or not any('其他权益工具持有' in compact(s) for _,s in scope):
        return {}
    evidence={}
    labels=('净利润','归属于母公司股东的净利润','归属于母公司其他权益工具持有者的净利润','少数股东损益')
    for i,(p,raw) in enumerate(scope):
        if not re.match(r'^(?:五、净利润|[123]\.(?:归属于母公司|少数股东))',compact(raw)):
            continue
        for j in range(i,min(i+4,len(scope))):
            row=' '.join(v.strip() for _,v in scope[i:j+1])
            match=re.fullmatch(r'(.+?)\s+('+N+r')\s+('+N+r')',row)
            if match:
                label=re.sub(r'^(?:五、|[123]\.)','',compact(match[1]))
                label=re.sub(r'\(净亏损以.+?号填列\)$','',label)
                if label in labels:
                    k=labels.index(label)
                    if k in evidence:
                        return {}
                    evidence[k]=dict(page=p,line=row,value=float(match[2].replace(',','')),prior=float(match[3].replace(',','')))
                break
    if len(evidence)!=4:
        return {}
    for col in ('value','prior'):
        if abs(evidence[0][col]-sum(evidence[idx][col] for idx in (1,2,3)))>1.51:
            return {}
    # 只取同一合并表明确披露的总净利润，其他权益工具持有人的归属口径另行核对。
    return {'total_net_profit':dict(page=evidence[0]['page'],unit=anchor['unit'],line=evidence[0]['line'],
               value=evidence[0]['value']*SCALES[anchor['unit']],components=list(evidence.values()),
               sourceTitle=anchor['sourceTitle'],method='three_component_reconciliation')}


def verify_profit_row(pages,items):
    """换行归母净利润有时还会形成第二个净利润匹配，按合并归属金额反查带编号的总额行。"""
    parent,minor=(items.get(key,{}) for key in ('parent_net_profit','minority_profit'))
    if not parent.get('page') or not minor.get('page') or '合并' not in parent.get('sourceTitle',''):
        return {}
    if abs(parent['page']-minor['page'])>1 or any(parent[k]!=minor[k] for k in ('sourceTitle','unit','cellIndex','order')):
        return {}
    unit=parent['unit']
    idx=parent['cellIndex']
    count=2 if parent['order']=='current_comparison' else 4
    p=parent['page']
    summed=parent['value']+minor['value']
    entries=[]
    for n in (p-1,p):
        lines=pages.get(str(n),'').splitlines()
        for i,l in enumerate(lines):
            if not re.match(r'^[四五六]、净利润',compact(l)):
                continue
            for j in range(i,min(i+3,len(lines))):
                text=' '.join(row.strip() for row in lines[i:j+1])
                tokens=text.split()
                if len(tokens)<=count or not all(re.fullmatch('(?:'+N+r'|\('+N+r'\))',x) for x in tokens[-count:]):
                    continue
                label=compact(''.join(tokens[:-count]))
                if not re.fullmatch(r'[四五六]、净利润(?:\(净亏损.+?填列\))?',label):
                    break
                v=tokens[-count:][idx]
                value=float(v.strip('()').replace(',',''))*SCALES[unit]*(-1 if v.startswith('(') else 1)
                if abs(value-summed)<=1.01*SCALES[unit]:
                    entries.append(dict(value=value,line=text,page=n,unit=unit,cellIndex=idx,order=parent['order'],
                        sourceTitle=parent['sourceTitle'],method='matched_profit_attribution',components=[parent,minor]))
                break
    return {'total_net_profit':entries[0]} if len(entries)==1 else {}

