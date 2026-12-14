"""按原件页码保留合并报表候选单元格。独立布局复核不覆盖原提取目录。"""
import argparse
import gzip
import json
import re
from pathlib import Path
from concurrent.futures import ProcessPoolExecutor
from collections import Counter
from cache_cninfo_statement_pages import STORE, DOWNLOAD, AUDIT, read, sha256, page_path, atomic

SUPPLEMENT = STORE / 'supplements/manifest.json'
TABLES = STORE / 'tables'
SCALES = {'元':1, '千元':1000, '万元':10000, '百万元':1000000, '亿元':100000000}
UNIT = re.compile(r'(?:单位(?:均)?(?:为|:)?(?:人民币)?|人民币)(百万元|千元|万元|亿元|元)')
TITLE = re.compile(r'^(?:[一二三四五六七八九十0-9()]+[、.、:]?)?(合并及母公司|合并及公司|合并和母公司|合并|母公司|公司|母行|银行|本行|本公司)?(年初至报告期末|年初到报告期末|年初至报告期末的|年初至本报告期末|本报告期)?(资产负债表|利润表|现金流量表|股东权益变动表|所有者权益变动表)(?:\(续\d*\)|-?续\d*|[：:])?$')
LABELS = {
    '资产负债表':{
        'total_assets':r'资产(?:总计|合计|总额)',
        'parent_equity':r'归属(?:于)?(?:母公司|本公司)(?:所有者|普通股股东|股东)(?:\(或股东\))?权益(?:\(或股东权益\))?(?:合计|总计)?',
        'total_equity':r'(?:所有者|股东)(?:\(或股东\))?权益(?:\(或股东权益\))?(?:合计|总计)',
        'minority_equity':r'少数股东权益',
        'total_liabilities':r'负债(?:合计|总计|总额)',
        'paid_in_capital':r'(?:股本|实收资本(?:\(或股本\))?)',
    },
    '利润表':{
        'total_revenue':r'营业总收入',
        'operating_revenue':r'营业收入',
        'operating_cost':r'营业成本',
        'total_net_profit':r'净利润(?:\(净?亏损.*?\))?',
        'parent_net_profit':r'归属(?:于)?(?:母公司|本公司)(?:所有者|股东|普通股股东)(?:的?净利润)?(?:\(净?亏损.*?\))?',
        'minority_profit':r'少数股东损益(?:\(净?亏损.*?\))?',
    },
    '现金流量表':{'net_cash_operate':r'经营活动产生的现金流量净额'}
}
REQUIRED = ('total_assets','parent_equity','total_revenue','operating_revenue','operating_cost','total_net_profit','parent_net_profit','net_cash_operate')
PATTERNS = {s:re.compile('^(?:'+'|'.join('(?P<'+k+'>'+p+')' for k,p in fields.items())+')$') for s,fields in LABELS.items()}
PREFIX = re.compile(r'^(?:(?:[一二三四五六七八九十0-9]+[、.])|(?:\([一二三四五六七八九十0-9]+\))|(?:(?:其中|加|减):))+')
CELL = re.compile(r'(?:[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\)|[-—–])')
NOTE = re.compile(r'(?:附注)?(?:[一二三四五六七八九十]+)?(?:\([一二三四五六七八九十0-9]+\)|[0-9]{1,3}|[、.]){1,4}')
NORMAL = str.maketrans({'−':'-', '－':'-', '至':'至','–':'-', '—':'-', '﹣':'-', '，':',', '：':':', '（':'(', '）':')'})


def compact(s):
    return ''.join(s.translate(NORMAL).split())


def amount(v, scale):
    if v in ('-','—','–'):
        return None
    x = float(v.strip('()').replace(',',''))
    return round((-x if v.startswith('(') else x) * scale, 4)


def extract_row(line, statement, count, index, scale, notes):
    # 从尾部解析数据列；只在表头有附注列时允许去掉明确附注编号。
    parts = line.translate(NORMAL).split()
    if len(parts) <= count or not all(CELL.fullmatch(x) for x in parts[-count:]):
        return
    label = ''.join(parts[:-count])
    label = re.sub(r'^\((?:未经|经|已)审计\)', '', label)
    label = PREFIX.sub('', label)
    label = re.sub(r'^其中:', '',label)
    match = PATTERNS[statement].fullmatch(label)
    if not match and notes:
        for n in range(1,min(4,len(parts)-count)):
            suffix=''.join(parts[-count-n:-count])
            if all(NOTE.fullmatch(s) for s in suffix.split(',')):
                match=PATTERNS[statement].fullmatch(label.removesuffix(suffix))
                if match:
                    break
    if not match:
        return
    cell = parts[-count:][index]
    value = amount(cell,scale)
    if value is not None:
        return match.lastgroup,value


def read_section(lines, start, stop, title, period):
    page = lines[start][0]
    group, scope, statement = title.groups()
    if statement not in LABELS or not (group or '').startswith('合并') or scope=='本报告期':
        return
    rows = []
    for idx in range(start+1, stop):
        if lines[idx][0] > page+5:
            break
        rows.append(lines[idx])
    header = compact(''.join(l for _,l in rows[:20]))[:430]
    header = re.split('货币资金|现金及存放|营业收入|营业总收入|销售商品|经营活动产生的现金流量:',header)[0]
    unit_hit = UNIT.search(header)
    if not unit_hit:
        unit_hit = UNIT.search(compact(''.join(l for p,l in lines[max(start-3,0):start] if p==page)))
    if not unit_hit:
        return
    unit = unit_hit[1]
    y,q = int(period[:4]),int(period[-1])
    dates = re.findall(r'20[12]\d(?=年|[-./]\d{1,2}[-./])',header)
    # 仅接受明确当期在前、比较期在后的表头。
    if str(y-1) in dates and (str(y) not in dates or dates.index(str(y-1)) < dates.index(str(y))):
        return
    matching = str(y) in dates and str(y-1) in dates
    if statement == '资产负债表':
        matching |= bool(re.search(r'期末(?:余额|数)?.{0,10}(?:期初|年初|上年)',header))
        matching |= bool(re.search(rf'{y}年0?{q*3}月(?:30|31)日{y}年0?1月0?1日',header))
    else:
        matching |= bool(re.search(r'本(?:期|年)(?:发生额|金额|数)?.{0,10}上(?:期|年)',header))
    if not matching:
        return
    index,count = 0,2
    order = 'current_comparison'
    if statement=='资产负债表' and re.search(rf'{y}年0?{q*3}月(?:30|31)日{y}年0?1月0?1日{y-1}年12月31日',header):
        order,count = 'current_opening_previous',3
    if group != '合并':
        count = 4
        groups = re.findall(r'合并|母?公司|本集团|本行',header)
        cols = re.search(r'本集团本银?行|本集团母?公司|合并母?公司|中国银行集团中国银行|集团银行',header)
        if re.search(r'合并数?合并数?(?:母?公司数?){2}',header) or groups[-4:] in (['合并','合并','公司','公司'],['合并','合并','母公司','母公司']) or (cols and dates[-4:]==[str(y),str(y-1)]*2):
            order = 'group_group_company_company'
        elif re.search(r'(?:合并数?母?公司数?){2}',header):
            order = 'group_company_group_company'
        else:
            return
    if q == 3 and statement != '资产负债表':
        quarter = re.search(r'0?7月?(?:1日)?[-至到]0?9月|第三季度(?!报告)|本报告期',header)
        ytd = re.search(r'(?<!\d)0?1月?(?:1日)?[-至到]0?9月|年初[至到]|前九个月',header)
        if quarter and not scope:
            if not ytd or count==4:
                return
            count = 4
            # 依据列头顺序取本期累计，绝不把第三季度单季再作差。
            if re.search(r'7-9月.*?7-9月.*?1-9月.*?1-9月',header):
                index = 2
            elif re.search(r'1-9月.*?1-9月.*?7-9月.*?7-9月',header):
                index = 0
            else:
                return
            order = 'four_periods'
        elif not ytd and not scope and not re.search('1月1日.*9月30日',header):
            return
    for j,(p, raw) in enumerate(rows):
        if not re.search(r'资产|负债|股本|权益|营业|净利润|经营活动|母公司|少数股东|实收资本', raw.replace(' ','')):
            continue
        args = statement,count,index,SCALES[unit],'附注' in header or '注释' in header
        # 附注编号与第一列在本行、第二列被换行时，不将附注编号当作金额。
        if j+1<len(rows) and p==rows[j+1][0] and CELL.fullmatch(rows[j+1][1].translate(NORMAL)) and len(raw.split())>=count+1:
            raw+=' '+rows[j+1][1]
        parsed = extract_row(raw,*args)
        for next_p,next_raw in rows[j+1:j+3]:
            if parsed or next_p!=p or re.search(r'[\d,]\d\s*$',raw) or len(raw)>65:
                break
            raw += ' '+next_raw
            parsed = extract_row(raw,*args)
        if parsed:
            k,v = parsed
            evidence=dict(value=v, page=p, line=raw, unit=unit, sourceTitle=title[0], cellIndex=index, order=order)
            if k=='operating_cost' and v<0:
                # 只在成本及另外两项期间费用均以负数列报时统一方向。
                corroboration=[]
                for _,expense in rows:
                    if re.match('^(?:减[:：])?(?:销售|管理|研发)费用',compact(expense)) and len(expense.split())>count:
                        cell=expense.translate(NORMAL).split()[-count:][index]
                        if CELL.fullmatch(cell) and (amount(cell,1) or 0)<0:
                            corroboration.append(expense)
                if len(corroboration)<2:
                    continue
                evidence.update(value=-v, presentedValue=v, signedExpenses=corroboration)
            yield k,evidence


def parse(pages, period):
    lines, sections, found, conflicts = [],[],{},set()
    for page,text in pages.items():
        # 表后输出标题的版面，按同一页的“项目 附注 年度”边界将表头归位。
        trailing=re.search(r'(?m)^(合并|母公司)(资产负债表|利润表|现金流量表)\s*\n20\d\d年?[^\n]*\n单位[^\n]*(?:\n公司负责人[^\n]*)?\Z',text.strip())
        if trailing:
            points=list(re.finditer(r'(?m)^项\s*目\s+(?:附注\s+)?20\d\d',text[:trailing.start()]))
            if points:
                pos=points[-1].start()
                text=text[:pos]+trailing[0]+'\n'+text[pos:trailing.start()]
        # 个别财报按绘制顺序输出，页面标题和列头在表体末尾。只对明确的四列合并数/公司数重排。
        if '合并数公司数合并数公司数' in compact(text):
            m=re.search(r'(?m)^\s*(资产负债表|利润表|现金流量表)(?:（续）)?[ \t]*\n(货币单位[^\n]+\n20[^\n]+)\s*$',text)
            if m:
                text='合并及公司'+m[1]+'\n'+m[2]+'\n'+text[:m.start()]
        for raw in text.splitlines():
            if not raw.strip():
                continue
            if len(raw)<54 and '表' in raw:
                label=compact(raw).replace('合并及银行','合并及公司')
                label=re.sub(r'^'+period[:4]+r'年(?:度|0?\d{1,2}月\d+日|1-\d+月|半年度|1月1日至\d+月\d+日止期间)(?=合并|母公司|公司|银行)','',label)
                label=re.sub(r'^合并(资产负债表|利润表|现金流量表)[和及](?:母公司)?\1',r'合并及公司\1',label)
                title=TITLE.fullmatch(label.replace('(未经审计)',''))
                if title:
                    sections.append((len(lines),title))
            lines.append((int(page),raw.strip()))
    for i,(start,title) in enumerate(sections):
        stop = sections[i+1][0] if i+1<len(sections) else len(lines)
        for k,item in read_section(lines,start,stop,title,period):
            if k in found and abs(found[k]['value']-item['value'])>.01:
                conflicts.add(k)
            found[k] = item
    for k in conflicts:
        found.pop(k,None)
    for a,b,c in [('total_assets','total_liabilities','total_equity'),('total_net_profit','parent_net_profit','minority_profit'),
                  ('total_equity','parent_equity','minority_equity')]:
        if all(k in found for k in [a,b,c]):
            diff=abs(found[a]['value'] - found[b]['value'] - found[c]['value'])
            if diff>max(.03,2*max(SCALES[found[k]['unit']] for k in (a,b,c))):
                conflicts.update([a,b,c])
                if a=='total_assets':
                    conflicts.add('parent_equity')
    for k in conflicts:
        found.pop(k,None)
    for total,parent,minority in [('total_net_profit','parent_net_profit','minority_profit'),
                                  ('total_equity','parent_equity','minority_equity')]:
        if minority not in found or {total,parent,minority}.intersection(conflicts):
            continue
        # 仅接受同张合并表中明确列出的两项，不将空白的少数股东损益视为零。
        if parent not in found and total in found:
            target,base,sign=parent,total,-1
        elif total=='total_net_profit' and total not in found and parent in found:
            target,base,sign=total,parent,1
        else:
            continue
        a,b=found[base],found[minority]
        if (abs(a['page']-b['page'])<=1 and
                all(a[k]==b[k] for k in ['unit','cellIndex','order','sourceTitle'])):
            found[target]=dict(value=round(a['value']+sign*b['value'],4),
                               derivedFrom=[base,minority],operator='+' if sign==1 else '-',
                               pages=[a['page'],b['page']],unit=a['unit'])
    return {'items':found, 'conflicts':sorted(conflicts)}


def parse_job(job):
    code,period,r,parser_hash = job
    out = TABLES / code / (r['announcementId']+'.json')
    f = page_path(r)
    if not f.exists():
        return 'pending',0
    if out.exists():
        old=read(out)
        if old['parserSha256']==parser_hash and old['pdfSha256']==r['sha256']:
            return 'cached',len(old['items'])
    with gzip.open(f,'rt',encoding='utf8') as stream:
        pdf=json.load(stream)
    if pdf['pdfSha256']!=r['sha256']:
        raise ValueError('原件与报表页缓存身份不符')
    result=parse(pdf['pages'],period)
    record=dict(code=code,period=period,announcementId=r['announcementId'],pdfSha256=r['sha256'],
                parserSha256=parser_hash, **result)
    atomic(out,record)
    return 'parsed',len(result['items'])


def reports(manifest):
    for s in manifest['sources']:
        for r in s['reports']:
            yield s['code'],r


def main(workers):
    parser_hash=sha256(Path(__file__))
    tasks=[(code,r['period'],v,parser_hash) for file in [DOWNLOAD,SUPPLEMENT] if file.exists()
           for code,r in reports(read(file)) for v in [r,*r['alternateOriginals']] if v.get('sha256')]
    counts,items=Counter(),Counter()
    with ProcessPoolExecutor(max_workers=workers) as pool:
        for i,(status,n) in enumerate(pool.map(parse_job,tasks,chunksize=18),1):
            counts[status]+=1
            if status!='pending':
                items[n]+=1
            if i%1000==0:
                print(i,counts,items,flush=True)
    summary=dict(counts=counts,itemDistribution=items,parserSha256=parser_hash)
    atomic(AUDIT/'table-pass.json',summary)
    print(summary)


if __name__=='__main__':
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--workers',default=5,type=int)
    main(cli.parse_args().workers)

