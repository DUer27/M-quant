"""原件合并利润表、现金流量表的补充布局。只补同一原表中明确可辨的金额。"""
import re
from decimal import Decimal


FLOW = ('total_revenue', 'operating_revenue', 'operating_cost',
        'total_net_profit', 'parent_net_profit', 'net_cash_operate')
SCALE = {'元': 1, '千元': 1000, '万元': 10000, '百万元': 1000000, '亿元': 100000000}
TRANS = str.maketrans('（），：．－−–—﹣', '(),:.-----')
UNIT = re.compile(r'(?:单位(?:均)?(?:为|:)?(?:人民币)?|人民币)(百万元|千元|万元|亿元|元)')
CN = '一二三四五六七八九十百零〇'
TITLE = re.compile(
    rf'^(?:[{CN}\d().、:-]+)?(?:截至)?(?:20\d\d年[年月日0-9止个度半期间{CN}至到-]*)?'
    r'(?:未经审计)?(合并(?:[和及](?:母公司|公司))?)'
    r'(年初[至到]本?报告期末的?)?(利润表|现金流量表)(?:\(未经审计\))?$')
BOUND = re.compile(r'(?:资产负债表|利润表|现金流量表|权益变动表|报表附注)(?:\(未经审计\))?$')
PREFIX = re.compile(rf'^(?:[{CN}\d]+[.、]|\([{CN}\d]+\)|(?:其中|减|加):|△)+')
NOTE = re.compile(rf'(?:(?:注释|附注)?[{CN}、/.,()a-zA-Z\-0-9]{{1,28}})')
NUM = r'(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?'
CELL = re.compile(rf'(?:[+-]?{NUM}|\({NUM}\)|-|不适用)')
NET = r'(?:净利润(?:/\(?亏损\)?)?|净\(亏损\)/利润|净亏损(?:/利润)?|\(净亏损\)/净利润)'
LABELS = {
    'total_revenue': '营业总收入',
    'operating_revenue': '营业收入',
    'operating_cost': '营业成本',
    'gross_cost': '营业总成本',
    'total_net_profit': NET,
    'parent_net_profit': r'归属(?:于)?(?:母公司|本公司)(?:所有者|股东)的?' + NET,
    'minority': r'少数股东损益|归属于少数股东的?' + NET,
    'inflow': '经营活动现金流入小计',
    'outflow': '经营活动现金流出小计',
    'net_cash_operate': r'经营活动(?:产生(?:的|/\(使用\)的)?|使用的)?现金流量净额',
    'selling': '销售费用', 'admin': '管理费用', 'research': '研发费用', 'tax': '税金及附加',
}
MATCH = re.compile('^(?:' + '|'.join(f'(?P<{k}>{v})' for k, v in LABELS.items()) + ')$')


def _compact(line):
    return ''.join(line.translate(TRANS).split())


def _columns(header, period, combined, ytd_title):
    """不能仅凭标题里的 1—9 月判定四列表的列序。"""
    y, q = int(period[:4]), int(period[-1])
    h = header.replace('人民币', '').replace('未经审计', '')
    years = [int(v) for v in re.findall(r'(20\d\d)(?=年)', h)]
    pair = [y, y-1]
    relative = bool(re.search(r'本(?:期|年)(?:发生额|金额|数)?.{0,8}上(?:期|年)', h))
    if re.search('调整前|重列前|更正前|追溯调整|经重置', h):
        return
    if q == 3:
        ytd = r'(?:0?1月?(?:0?1日)?[-至到]0?9月|前三季度|前九个月|年初[至到]|止[9九]个月)'
        quarter = r'(?:0?7月?(?:0?1日)?[-至到]0?9月|第三季度(?!报告)|止[3三]个月|本报告期)'
        cols = re.split(r'20\d\d年', h)[1:]
        if re.search(quarter, h):
            if combined or len(cols) < 4:
                return
            types = []
            for col in cols[-4:]:
                is_ytd, is_quarter = bool(re.search(ytd, col)), bool(re.search(quarter, col))
                if is_ytd == is_quarter:
                    return
                types.append(is_ytd)
            keys = list(zip(years[-4:], types))
            if set(keys) != {(yr, scope) for yr in pair for scope in (True, False)}:
                return
            return 4, keys.index((y, True)), 'four_periods'
        if not (ytd_title or re.search(ytd, h)):
            return
    if combined:
        if re.search(r'合并数?(?:母?公司数?)合并数?(?:母?公司数?)', h) and years[-2:] == pair:
            return 4, 0, 'group_company_group_company'
        if years[-4:] == pair*2 or re.search(r'(?:本期发生额上期发生额){2}', h):
            if re.search(r'合并(?:数)?(?:合并(?:数)?)?.{0,28}母?公司', h):
                return 4, 0, 'group_group_company_company'
        return
    if years[-2:] == pair or (relative and y-1 not in years):
        return 2, 0, 'current_comparison'
    if years[-2:] == pair[::-1]:
        return 2, 1, 'comparison_current'


def _row(line, count, index, notes):
    text = line.translate(TRANS)
    text = re.sub(r'\(\s+([\d,]+(?:\.\d+)?)\s*\)', r'(\1)', text)
    text = re.sub(r'\(([\d,]+(?:\.\d+)?)\s+\)', r'(\1)', text)
    tokens = text.split()
    if notes and len(tokens) > count+1 and re.fullmatch(rf'[{CN}、()]+', tokens[-1]):
        tokens.pop()
    if len(tokens) <= count or not all(CELL.fullmatch(s) for s in tokens[-count:]):
        return
    value = tokens[-count:][index]
    if value in ('-', '不适用'):
        return
    for n in range(0, min(5, len(tokens)-count) if notes else 1):
        if n:
            suffix = ''.join(tokens[-count-n:-count])
            if suffix.count('(') != suffix.count(')'):
                continue
            if not NOTE.fullmatch(suffix) or re.search(r'\d{4}|\d,\d{3}|\d\.\d\d', suffix):
                continue
        label = PREFIX.sub('', ''.join(tokens[:-count-n]))
        label = re.sub(r'\(净?亏损(?:总额)?以[^()]*填列\)$', '', label)
        hit = MATCH.fullmatch(label)
        if hit:
            num = Decimal(value.strip('()').replace(',', ''))
            return hit.lastgroup, -num if value.startswith('(') else num


def _section(section, title, period, items):
    combined = title[1] != '合并'
    cash = title[3] == '现金流量表'
    start = next((j for j, (_, r) in enumerate(section[:23])
                  if re.search('经营活动产生|销售商品' if cash else '营业总?收入', _compact(r))), None)
    if start is None:
        return {}
    header = _compact(''.join(s for _, s in section[:start]))
    units = set(UNIT.findall(header))
    if len(units) != 1 or re.search('(?:美元|港元|人民币元折算)', header):
        return {}
    unit = units.pop()
    layout = _columns(header, period, combined, title[2])
    if not layout:
        return {}
    count, index, order = layout
    found, conflicts, consumed = {}, set(), -1
    for j in range(start, len(section)):
        if j <= consumed:
            continue
        pg, line = section[j]
        if re.search('投资活动产生' if cash else '其他综合收益|每股收益', _compact(line)):
            break
        if not re.search('营业|经营活动|净利|净亏|净[(（]|归属|少数股东|费用|税金', _compact(line)):
            continue
        if j and _compact(line).startswith('净利润') and re.search(
                r'持续经营|终止经营|实现的|所有者的?|股东的?|持有者的?', _compact(section[j-1][1])[-8:]):
            continue
        for end in range(j, min(j+10, len(section))):
            if end > j:
                if section[end][0] != pg or re.search(r'\d[.,]\d{2,3}\)?\s*$', line):
                    break
                line += ' ' + section[end][1]
            parsed = _row(line, count, index, '附注' in header or '注释' in header)
            if not parsed:
                continue
            key, x = parsed
            consumed = end
            if end+1 < len(section) and section[end+1][0] == pg and CELL.fullmatch(_compact(section[end+1][1])):
                break
            val = float(x*SCALE[unit])
            if key in found and found[key]['value'] != val:
                conflicts.add(key)
            found[key] = dict(value=val, page=pg, unit=unit, line=line, sourceTitle=title[0],
                              cellIndex=index, order=order, header=header, layout='flow_statement')
            break
    if conflicts:
        return {}
    v = {k: r['value'] for k, r in found.items()}
    tol = .03 if unit == '元' else 2*SCALE[unit]
    if cash:
        if not {'net_cash_operate', 'inflow', 'outflow'} <= v.keys():
            return {}
        if abs(v['net_cash_operate'] - v['inflow'] + abs(v['outflow'])) > tol:
            return {}
        found['net_cash_operate']['cashCheck'] = [found['inflow'], found['outflow']]
        return {'net_cash_operate':found['net_cash_operate']}
    if v.get('operating_cost', 0) < 0:
        neg = [found[k]['line'] for k in ('selling','admin','research','tax') if v.get(k,0) < 0]
        if len(neg) >= 2:
            v['operating_cost'] *= -1
            found['operating_cost'].update(value=v['operating_cost'], presentedValue=-v['operating_cost'],
                                           signedExpenses=neg)
        else:
            found.pop('operating_cost')
    if any(abs(items[k]['value']-found[k]['value']) > .03 for k in items.keys() & found.keys()):
        return {}
    if v.get('total_revenue', float('inf')) + tol < v.get('operating_revenue', 0):
        return {}
    if 'gross_cost' in v and v.get('operating_cost',0) > abs(v['gross_cost']) + tol:
        found.pop('operating_cost', None)
    if {'total_net_profit','parent_net_profit','minority'} <= v.keys():
        if abs(v['total_net_profit']-v['parent_net_profit']-v['minority']) > tol:
            if not any('其他权益工具' in _compact(r) for _, r in section):
                found.pop('total_net_profit')
            found.pop('parent_net_profit')
        else:
            found['parent_net_profit']['minorityCheck'] = found['minority']
    if not {'operating_revenue','total_revenue'} & found.keys():
        return {}
    return {k: row for k, row in found.items() if k in FLOW and k != 'net_cash_operate'}


def recover(pages, period, code, items):
    """只补缺失字段。表头不明、冲突、跨文件和比较期均不补。"""
    if set(FLOW) <= items.keys():
        return {}
    lines = [(int(p), r.strip()) for p in sorted(pages, key=int)
             for r in pages[p].splitlines() if r.strip()]
    output, conflicts = {}, set()
    for i, (p, raw) in enumerate(lines):
        if '表' not in raw or '合' not in raw or len(raw) > 64:
            continue
        title = TITLE.fullmatch(_compact(raw))
        if not title:
            continue
        if not set(FLOW[-1:] if title[3] == '现金流量表' else FLOW[:-1]) - items.keys():
            continue
        rows = []
        last = p
        for j in range(i+1, min(len(lines), i+147)):
            pg, line = lines[j]
            if pg > last+1 or pg > p+3 or ('表' in line and BOUND.search(_compact(line))):
                break
            rows.append((pg,line))
            last = pg
        for k, row in _section(rows, title, period, items).items():
            if k in items:
                continue
            if k in output and output[k]['value'] != row['value']:
                conflicts.add(k)
            output[k] = row
    return {k:r for k,r in output.items() if k not in conflicts}
