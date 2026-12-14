"""只从当期合并利润表取收入。输出追加证据，不修改传入字段或文件。"""
import re
from decimal import Decimal

TOTAL, SALES = 'total_revenue', 'operating_revenue'
SCALES = {'元': 1, '千元': 1000, '万元': 10000, '百万元': 1000000, '亿元': 100000000}
LABELS = {TOTAL: '营业总收入', SALES: '营业收入'}
COLUMNS = {'current_comparison': 2, 'group_group_company_company': 4,
           'group_company_group_company': 4, 'four_periods': 4}
NORMAL = str.maketrans('（），：－—–−', '(),:----')
CELL = re.compile(r'(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?')
NOTE = re.compile(r'(?:附注|注释)?[一二三四五六七八九十\d()、,\-]{1,28}')
FINANCE = re.compile(r'(?:证券|银行|保险|金融控股|期货|信托)(?:股份有限|有限|集团|\(集团\))公司|'
                     r'(?:银行|证券|保险|信托)\(集团\)股份有限公司|利息净收入|手续费及佣金净收入|保险服务收入')


def compact(line):
    return ''.join(line.translate(NORMAL).split())


def read_row(line, key, count, idx, unit, notes):
    """保留两期或四列的原始分隔，避免将附注序号当作收入。"""
    tokens = line.translate(NORMAL).split()
    label = LABELS[key]
    if not re.match(r'^(?:一、|1\.|其中:)?' + label, ''.join(tokens)):
        return
    choices = []
    for tail_note in (False, True):
        if tail_note and (not notes or not NOTE.fullmatch(tokens[-1]) or CELL.fullmatch(tokens[-1])):
            continue
        parts = tokens[:-1] if tail_note else tokens
        if len(parts) <= count:
            continue
        prefix = re.sub(r'^(?:一、|1\.|其中:)', '', ''.join(parts[:-count]))
        if not prefix.startswith(label):
            continue
        note = prefix[len(label):]
        if note and (not NOTE.fullmatch(note) or tail_note or
                     (not notes and not re.search(r'[一二三四五六七八九十]\(\d+\)', note))):
            continue
        if note and CELL.fullmatch(note) and (',' in note or len(note) > 3):
            continue
        cells = parts[-count:]
        if any(s != '-' and not CELL.fullmatch(s) for s in cells) or cells[idx] == '-':
            continue
        choices.append(float(Decimal(cells[idx].replace(',', '')) * SCALES[unit]))
    if len(choices) == 1:
        return choices[0]


def summary_match(pages, amount, unit, period):
    """摘要仅用作明确的同值交叉验证。单位须在该行或紧邻标题出现。"""
    for page in sorted(pages, key=int):
        if int(page) > 12:
            break
        lines = pages[page].splitlines()
        for i, line in enumerate(lines):
            if not re.match(r'^营业收入(?:\(|\d)', compact(line)):
                continue
            header = compact(''.join(lines[max(0, i - 12):i]))
            if not re.search('主要会计数据|主要财务数据|主要财务指标|主要经济指标|本报告期|上年同期', header):
                continue
            m = re.search(r'营业收入\((?:人民币)?(百万元|万元|千元|亿元|元)\)', compact(line))
            units = re.findall(r'单位(?:为|:)?(?:人民币)?(百万元|万元|千元|亿元|元)', header)
            if (m[1] if m else units[-1] if units else None) != unit:
                continue
            values = [s for s in line.split() if CELL.fullmatch(s)]
            if period.endswith('Q3'):
                if not re.search('年初至|年初到|前九个月|1-9月', header):
                    continue
                if '本报告期' in header and '年初' in header and header.index('本报告期') < header.index('年初'):
                    values = values[1:]
            if values and Decimal(values[0].replace(',', '')) * SCALES[unit] == Decimal(str(amount)):
                return {'page': int(page), 'line': line.strip(), 'unit': unit}


def recover(pages, period, code, items):
    """已核实列位作为锚点。只补缺少的一项，有疑义、行业不适用或缺少合并范围时放弃。"""
    if (TOTAL in items) == (SALES in items):
        return {}
    anchor = TOTAL if TOTAL in items else SALES
    target = SALES if anchor == TOTAL else TOTAL
    src = items[anchor]
    page = str(src.get('page', ''))
    idx = src.get('cellIndex')
    count = COLUMNS.get(src.get('order'))
    unit = src.get('unit')
    title = compact(src.get('sourceTitle', ''))
    if (page not in pages or unit not in SCALES or not count or idx not in (0, 2) or idx >= count
            or '合并' not in title or '利润表' not in title or '本报告期' in title):
        return {}
    lines = [s.strip() for s in pages[page].splitlines() if s.strip()]
    norm = [compact(line) for line in lines]
    matches = [i for i, line in enumerate(norm) if line == compact(src.get('line', ''))]
    if len(matches) != 1:
        return {}
    pos = matches[0]
    sections = [j for j in range(pos) if '合并' in norm[j] and norm[j].endswith('利润表')]
    if not sections:
        return {}
    start = sections[-1]
    header = ''.join(norm[start:pos])
    if re.search(r'(?:本报告期|本期|年初至)?(?:母公司|母行)利润表', ''.join(norm[start + 1:pos])):
        return {}
    issuer = compact(pages.get('1', '')[:400] + pages.get('2', '')[:100])
    if FINANCE.search(issuer + ''.join(norm[start:pos + 10])):
        return {}
    if period.endswith('Q3') and not re.search('年初至|年初到|1-9月|1至9月|前三季度|1月1日.*9月30日|前九个月', header):
        return {}
    if not re.search(period[:4] + '年|本期|本年|报告期末', header):
        return {}
    notes = '附注' in header or '注释' in header
    if read_row(lines[pos], anchor, count, idx, unit, notes) != src.get('value'):
        return {}
    result = dict(page=int(page), sourceTitle=src['sourceTitle'], unit=unit, cellIndex=idx,
                  order=src['order'], anchorLine=lines[pos], period=period, code=code)
    # 优先核对明确列出的另一收入科目，允许附注在左、右或随行换行。
    lo, hi = (pos + 1, min(len(lines), pos + 4)) if anchor == TOTAL else (max(start + 1, pos - 3), pos)
    explicit = []
    for j in range(lo, hi):
        if not re.match(r'^(?:一、|1\.|其中:)?' + LABELS[target], norm[j]):
            continue
        for end in range(j + 1, min(hi, j + 3) + 1):
            line = ' '.join(lines[j:end])
            value = read_row(line, target, count, idx, unit, notes)
            if value is not None:
                explicit.append(dict(result, line=line, value=value, method='explicit_consolidated_row'))
                break
    if explicit:
        if len(explicit) != 1:
            return {}
        value = explicit[0]['value']
        if (target == SALES and value > src['value']) or (target == TOTAL and value < src['value']):
            return {}
        return {target: explicit[0]}
    # 对仅列一项收入的非金融企业，严格要求收入为首行，后面直接转入成本。
    cost = items.get('operating_cost', {})
    if (str(cost.get('page')) != page or cost.get('unit') != unit or cost.get('cellIndex') != idx
            or cost.get('order') != src['order'] or cost.get('sourceTitle') != src['sourceTitle']
            or not cost.get('value') or cost['value'] <= 0 or src['value'] <= 0):
        return {}
    if re.search('收入|手续费|保费|利息|利润总额|营业成本', ''.join(norm[start + 1:pos])):
        return {}
    if not re.match(r'^(?:一、)?' + LABELS[anchor], norm[pos]) or pos + 1 >= len(lines):
        return {}
    direct = re.match(r'^(?:二、)?减:营业成本', norm[pos + 1])
    cost_start = pos + 1 if direct else pos + 2
    if not direct and not re.match(r'^二、营业总成本', norm[pos + 1]):
        return {}
    cost_line = compact(cost.get('line', ''))
    if not cost_line or not ''.join(norm[cost_start:cost_start + 3]).startswith(cost_line):
        return {}
    if not re.search('税金及附加|销售费用|管理费用', ''.join(norm[cost_start + 1:cost_start + 6])):
        return {}
    if target == SALES:
        found = summary_match(pages, src['value'], unit, period)
        if not found:
            return {}
        result.update(summary=found, method='consolidated_and_summary_agree')
    else:
        if not direct:
            return {}
        result.update(method='single_consolidated_revenue_before_cost')
    result.update(line=lines[pos], value=read_row(lines[pos], anchor, count, idx, unit, notes),
                  costLine=cost['line'], statementBlock=lines[start:cost_start + 4])
    return {target: result}
