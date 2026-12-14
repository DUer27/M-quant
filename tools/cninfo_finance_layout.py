"""金融行业合并报表补取。列报差异单独保存，不能据此生成缺失的数字。"""
import re
from collections import defaultdict


BANKS = set('''000001 002142 600000 600015 600016 600036 600919 600926 601009 601077 601166
601169 601229 601288 601328 601398 601658 601818 601825 601838 601916 601939 601988 601998'''.split())
INSURERS = set('601318 601319 601336 601601 601628'.split())
BROKERS = set('''000166 000776 002736 600030 600837 600918 600958 600999 601059 601066 601136
601211 601236 601377 601688 601788 601878 601901 601995 601881'''.split())
FINANCIAL = BANKS | INSURERS | BROKERS
NORMAL = str.maketrans('（）－—−–，：', '()----,:')
SCALE = {'元':1,'千元':1000,'万元':10000,'百万元':1000000}
TITLE = re.compile(r'^(?:[\d一二三四五六七八九十、.()]+)?(?:未经审计|中期|财务报告|未经审核|简明)*'
                   r'(合并(?:及本?行|及银行|及公司|及母公司|和公司)?)'
                   r'(?:年初至报告期末|年初到报告期末)?(资产负债表|利润表|现金流量表)'
                   r'((?:和|及)(?:母公司|银行)?(?:资产负债表|利润表|现金流量表))?(?:\(续\d*\)|续)?$')
NUMBER = re.compile(r'(?:-?\d[\d,]*(?:\.\d+)?|\(\d[\d,]*(?:\.\d+)?\)|-)')
PREFIX = re.compile(r'^(?:[一二三四五六七八九十\d]+[、.]|\([一二三四五六七八九十\d]+\)|其中:|-)+' )
LABELS = {
    '资产负债表': {
        'total_assets':r'资产(?:合计|总计|总额)',
        'parent_equity':r'归属(?:于)?(?:母公司|本行|本公司|本银行)(?:股东|所有者)的?权益(?:合计|总计|总额)?',
        'minority_equity':r'少数股东权益',
        'total_equity':r'(?:股东|所有者)权益(?:合计|总计)',
    },
    '利润表': {
        'operating_revenue':r'营业收入(?:合计|总计)?',
        'total_revenue':r'营业总收入(?:合计)?',
        'total_net_profit':r'(?:本年|本期)?净利润(?:\(净亏损.*?\))?',
        'parent_net_profit':r'(?:归属(?:于)?)?(?:母公司|本行|本公司|本银行)(?:股东|所有者)(?:应占|享有|的|应享有的)?(?:本年|本期)?净利润',
        'minority_profit':r'少数股东(?:损益|的净利润)',
    },
    '现金流量表': {
        'net_cash_operate':r'经营活动(?:产生|使用)的?现金流量净额|经营活动产生的?现金流量净(?:流入|流出)(?:额)?',
    }
}


def clean(line):
    return ''.join(line.translate(NORMAL).split())


def layout(header, title, quarter, year):
    """核实年度、集团合并列与年初至期末列。保留同一年度当季和累计的不同排序。"""
    units = set(re.findall(r'(?:人民币|单位(?:均)?(?:为|:)?)'r'(百万元|千元|万元|元)', header))
    if len(units) != 1 or '国际财务报告准则' in header:
        return
    y, prev = str(year), str(year-1)
    dates = re.findall(r'20\d{2}(?=年)', header)
    both = title[1] != '合并' or bool(title[3])
    count, idx = (4 if both else 2), 0
    if both:
        if not re.search(r'本集团本(?:银)?行|本集团本公司|集团银行|合并合并(?:公司|母公司){2}',header):
            return
    flow = title[2] != '资产负债表'
    if flow and quarter == 3:
        nine = re.search(r'(?<!\d)0?1(?:月(?:1日)?)?[-至到]0?9月|前?九个月|止9个月|年初[至到]|前三季度',header)
        three = re.search(r'0?7(?:月(?:1日)?)?[-至到]0?9月|三个月|止3个月',header)
        if not nine:
            return
        if three:
            count *= 2
            intervals = re.findall(r'(20\d\d)年0?([17])(?:月(?:1日)?)?[-至到]0?9月', header)
            if len(intervals) >= count and (y,'1') in intervals[-count:]:
                idx = intervals[-count:].index((y,'1'))
                if idx >= 4 or sorted(intervals[-count:][:4]) != sorted([(y,'1'),(y,'7'),(prev,'1'),(prev,'7')]):
                    return
            elif dates[-count:] == [y,prev]*(count//2):
                ranges = re.findall(r'[17][-至]9月|[九三]个月',header)
                ranges = ranges[-count//2:]
                if len(ranges) < 2 or ranges[:2] not in (['九个月','三个月'],['三个月','九个月'],['1-9月','7-9月'],['7-9月','1-9月']):
                    return
                idx = 0 if ranges[0] in ('九个月','1-9月') else 2
            else:
                return
            return count,idx,units.pop()
    if dates[-count:] != [y,prev]*(count//2):
        return
    return count,idx,units.pop()


def sections(pages, period):
    for page, text in pages.items():
        if not re.search('合并|合 并',text):
            continue
        lines = [x.strip() for x in text.splitlines() if x.strip()]
        for i, line in enumerate(lines[:32]):
            match = TITLE.fullmatch(clean(line))
            if not match:
                continue
            rest = lines[i+1:]
            stop = next((j for j,l in enumerate(rest) if re.match(r'^[\d()、.一二三四五六七八九十]*(?:未经审计|中期|合并|母公司|银行|本行|本公司|公司)*(?:资产负债表|利润表|现金流量表|股东权益变动表)',clean(l))),len(rest))
            rest = rest[:stop]
            j = next((j for j,l in enumerate(rest) if re.search(r'(?:\d,\d{3}|\d\.\d\d)\)?(?:\s|$)',l)), min(16,len(rest)))
            header = clean(''.join(rest[:min(j,22)]))
            spec = layout(header,match,int(period[-1]),int(period[:4]))
            if spec:
                yield int(page),match[0],match[2],spec,header,rest


def entries(lines, kind, count, idx, unit, header):
    for j,line in enumerate(lines):
        parts = line.translate(NORMAL).split()
        if len(parts)<=count or not all(NUMBER.fullmatch(x) for x in parts[-count:]):
            continue
        token = parts[-count:][idx]
        if token=='-':
            continue
        label = PREFIX.sub('', ''.join(parts[:-count]))
        label = PREFIX.sub('',re.sub(r'^(?:\(未经审计\))+','',label))
        if '附注' in header:
            label = re.sub(r'(?:[一二三四五六七八九十]+、)?\(?\d{1,3}\)?$','',label)
        prev = clean(lines[j-1]) if j else ''
        if re.fullmatch(r'归属于(?:母公司|本行|本公司)(?:股东|所有者)的?',prev) and label in ('净利润','权益合计','股东权益合计'):
            label = prev + label
            line = lines[j-1] + ' ' + line
        if prev=='净利润归属于:' and label in ('母公司股东','本行股东','本公司股东'):
            label += '的净利润'
            line = lines[j-1]+' '+line
        key = next((k for k,regex in LABELS[kind].items() if re.fullmatch(regex,label)),None)
        if not key:
            continue
        value = float(token.strip('()').replace(',','')) * SCALE[unit]
        if token.startswith('('):
            value = -value
        if '流出' in label or '使用' in label:
            continue
        yield key, line, value


def recover(pages, period, code, items):
    if code not in FINANCIAL:
        return {}
    evidence = defaultdict(list)
    for p, title, kind, (n,idx,unit), header, lines in sections(pages,period):
        for key, line, value in entries(lines,kind,n,idx,unit,header):
            evidence[key].append(dict(value=value,page=p,line=line,unit=unit,sourceTitle=title,
                                      cellIndex=idx,order='verified_financial_columns',columnCount=n,header=header))
    result = {k:rows[0] for k,rows in evidence.items() if len({r['value'] for r in rows})==1}
    # 仅在同一份正式合并表两行可见时计算少数权益扣除项，缺失绝不按零处理。
    for total,minor,parent in [('total_equity','minority_equity','parent_equity'),
                               ('total_net_profit','minority_profit','parent_net_profit')]:
        if total not in result or minor not in result:
            continue
        a,b=result[total],result[minor]
        if a['page']!=b['page'] or a['sourceTitle']!=b['sourceTitle'] or a['unit']!=b['unit']:
            continue
        value=a['value']-b['value']
        if parent in result or parent in items:
            old=(items.get(parent) or result[parent])['value']
            if abs(old-value)>max(.03,2*SCALE[a['unit']]):
                for key in (total,minor,parent):
                    result.pop(key,None)
        elif parent not in evidence:
            result[parent]=dict(a,value=value,line=a['line']+' 减 '+b['line'],calculation=[total,'-',minor])
    return {k:v for k,v in result.items() if k not in items and k not in ('minority_profit','minority_equity','total_equity')}


def not_applicable(pages, period, code, items):
    """只标明合并利润表中未单列的项目。不能据此认定聚宽该列为空，或代替缺失值。"""
    if code not in FINANCIAL:
        return {}
    for p,title,kind,(n,idx,unit),header,lines in sections(pages,period):
        if kind != '利润表':
            continue
        text=clean(''.join(lines))
        if not re.search(r'利息净收入|净利息收入|保险服务收入|手续费及佣金净收入|已赚保费',text):
            continue
        revenue = next((l for l in lines if re.match(r'^(?:一、)?营业(?:总)?收入(?:合计)?[-(\d]',clean(l))),None)
        spending = next((l for l in lines if re.match(r'^(?:二、)?营业(?:总)?支出(?:合计)?[-(\d]',clean(l))),None)
        if not revenue or not spending or '营业利润' not in text:
            continue
        field_names={'operating_revenue':'营业收入','total_revenue':'营业总收入','operating_cost':'营业成本'}
        return {k:dict(reason='financial_statement_not_separately_presented',page=p,sourceTitle=title,
                       line=revenue+' | '+spending,header=header,unit=unit,verifiedVendorNull=False)
                for k,name in field_names.items() if k not in items and name not in text}
    return {}
