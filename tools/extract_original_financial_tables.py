"""保守提取首次披露PDF合并报表数值；不从供应商修订值回填，不以缺失补零。"""
from __future__ import annotations

import argparse
import gzip
import json
import re
import sys
import time

from strategy_pool_history import ROOT, DATA, read, sha256
from prepare_ohlcv_pool_backtests import atomic

sys.path.insert(0, str(DATA / 'dependencies'))
from pypdf import PdfReader
import pypdfium2

LABELS = {
    'balance': {
        'total_assets': ['资产总计', '资产合计'],
        'total_liabilities': ['负债合计'],
        'total_equity': ['所有者权益合计', '股东权益合计', '所有者权益（或股东权益）合计'],
        'parent_equity': ['归属于母公司所有者权益合计', '归属于母公司股东权益合计', '归属于母公司所有者权益（或股东权益）合计'],
        'paid_in_capital': ['股本', '实收资本（或股本）'],
    },
    'income': {
        'total_revenue': ['营业总收入'],
        'operating_revenue': ['营业收入'],
        'operating_cost': ['营业成本'],
        'total_net_profit': ['净利润', '净利润（净亏损以“－”号填列）', '净利润（净亏损以“-”号填列）'],
        'parent_net_profit': ['归属于母公司所有者的净利润', '归属于母公司股东的净利润', '归属于母公司股东的净利润（净亏损以“－”号填列）'],
        'minority_profit': ['少数股东损益'],
        'basic_eps': ['基本每股收益', '基本每股收益(元/股)', '基本每股收益（元/股）', '基本每股收益(人民币元)'],
    },
    'cashflow': {'net_cash_operate': ['经营活动产生的现金流量净额']},
}
HEADING = re.compile(r'^(?:[一二三四五六七八九十0-9]+[、.．])?(合并及母公司|合并及公司|合并|母公司|母行|本行|银行)?(资产负债表|利润表|现金流量表)(?:[（(]续[）)])?$')
NAMES = {'资产负债表': 'balance', '利润表': 'income', '现金流量表': 'cashflow'}
CELL = re.compile(r'^(?:[-−－]?\d[\d,，]*(?:\.\d+)?|[（(][-−－]?\d[\d,，]*(?:\.\d+)?[）)]|[-—–])$')


def clean_label(value):
    value = re.sub(r'\s+', '', value)
    value = re.sub(r'^(?:[一二三四五六七八九十]+[、.]|[（(][一二三四五六七八九十0-9]+[）)]|\d+[、.．])', '', value)
    value = re.sub(r'^(?:其中|加|减)[:：]', '', value)
    return value


def cells_of_line(line, first_value_column=None):
    parts = [part.strip() for part in re.split(r'\s{2,}', line.strip()) if part.strip()]
    if len(parts) < 3:
        return None
    label = parts[0]
    if first_value_column is not None:
        tokens = [part.group().strip() for part in re.finditer(r'\S(?:.*?\S)?(?=\s{2,}|$)', line)
                  if part.start() >= first_value_column - 5]
    else:
        tokens = parts[1:]
    if tokens and not CELL.fullmatch(tokens[0]):
        tokens = tokens[1:]  # 原表的“附注”列，不当作金额。
    if len(tokens) not in (2, 3, 4) or any(not CELL.fullmatch(token) for token in tokens):
        return None
    values = []
    for token in tokens:
        if token in ['-', '—', '–']:
            values.append(None)
            continue
        number = float(token.strip('()（）').replace(',', '').replace('，', '').replace('−', '-').replace('－', '-'))
        values.append(-number if token.startswith(('(', '（')) else number)
    return clean_label(label), values


def parse_pages(pages, year, quarter):
    sections = []
    for page_index, text in enumerate(pages):
        lines = text.splitlines()
        for position, line in enumerate(lines):
            heading = HEADING.fullmatch(re.sub(r'\s+', '', line))
            if heading:
                sections.append({'page': page_index, 'line': position,
                                 'consolidated': heading[1] in ['合并', '合并及公司', '合并及母公司'],
                                 'combinedCompanyColumns': heading[1] in ['合并及公司', '合并及母公司'],
                                 'statement': NAMES[heading[2]]})
    found = {}
    conflicts = []
    for section_index, section in enumerate(sections):
        if not section['consolidated']:
            continue
        boundary = sections[section_index + 1] if section_index + 1 < len(sections) else {'page': min(len(pages), section['page'] + 5), 'line': 0}
        lines = []
        for page in range(section['page'], min(boundary['page'] + 1, len(pages))):
            page_lines = pages[page].splitlines()
            low = section['line'] if page == section['page'] else 0
            high = boundary['line'] if page == boundary['page'] else len(page_lines)
            lines.extend((page + 1, line) for line in page_lines[low:high])
        header = '\n'.join(line for _, line in lines[:28])
        compact = re.sub(r'\s+', '', header)
        if str(year) not in header and (not pages or str(year) not in pages[0]):
            continue
        unit = re.search(r'(?:货币单位|金额单位|单位)(?:均为|为)?[:：]?(?:人民币)?(百万元|千元|万元|元)', compact)
        if not unit:
            # 报表单位有时紧邻标题之前，仍仅接受本页明确标注。
            unit = re.search(r'(?:货币单位|金额单位|单位)(?:均为|为)?[:：]?(?:人民币)?(百万元|千元|万元|元)', re.sub(r'\s+', '', pages[section['page']][:1800]))
        if not unit:
            continue
        multiplier = {'元': 1, '千元': 1000, '万元': 10000, '百万元': 1000000}[unit[1]]
        year_columns = [match.start() for _, line in lines[:28] if str(year) in line and str(year - 1) in line
                        for match in list(re.finditer(str(year), line))[:1]]
        first_value_column = max(year_columns, default=None)
        if first_value_column is None:
            labels = ('期末余额', '期末数') if section['statement'] == 'balance' else ('本期发生额', '本期金额') if quarter == 1 else ()
            marker_columns = [line.find(label) for _, line in lines[:28] for label in labels
                              if label in line and any(token in line for token in ['期初', '上期'])]
            first_value_column = max(marker_columns, default=None)
        if first_value_column is None:
            continue  # 没有明确当期/比较期列，保留缺失，不猜列方向。
        four_columns = section['statement'] == 'income' and quarter == 3 and bool(re.search(r'7[-—至到]9', compact)) and bool(re.search(r'1[-—至到]9', compact))
        company_columns = section['combinedCompanyColumns']
        if company_columns and (four_columns or not any(
                re.fullmatch(r'合并合并(?:母公司母公司|公司公司)', re.sub(r'\s+', '', line))
                for _, line in lines[:28])):
            continue  # 合并/单体共表必须明确显示前两列均为合并，不推断其他列顺序。
        for page, line in lines:
            parsed = cells_of_line(line, first_value_column)
            if parsed is None:
                continue
            label, values = parsed
            candidates = [item for item, labels in LABELS[section['statement']].items() if label in labels]
            if not candidates:
                continue
            if len(values) == 4 and not (four_columns or company_columns):
                continue  # 不猜四列的公司/合并或累计/单季方向。
            if (four_columns or company_columns) and len(values) != 4:
                continue
            current_index = 2 if four_columns else 0
            if values[current_index] is None:
                continue
            item = candidates[0]
            scale = 1 if item == 'basic_eps' else multiplier
            record = {'statement': section['statement'], 'item': item, 'value': values[current_index] * scale,
                      'unit': 'CNY_per_share' if item == 'basic_eps' else 'CNY', 'sourcePage': page, 'sourceLine': line.strip(),
                      'originalUnit': unit[1], 'rawCells': values, 'currentCellIndex': current_index,
                      'scope': 'cumulative_to_report_end' if section['statement'] != 'balance' else 'report_end'}
            record['columnPolicy'] = 'explicit_consolidated_then_company' if company_columns else 'explicit_quarter_then_cumulative' if four_columns else 'current_then_comparison'
            previous_index = current_index + 1
            if len(values) in (2, 4) and values[previous_index] is not None:
                record['comparisonValue'] = values[previous_index] * scale
                record['comparisonCellIndex'] = previous_index
                record['comparisonScope'] = 'prior_year_cumulative_same_period' if section['statement'] != 'balance' else 'comparison_balance_date_unresolved'
            if four_columns and values[0] is not None:
                record['explicitQuarterValue'] = values[0] * scale
            if item in found and abs(found[item]['value'] - record['value']) > max(.01, abs(record['value']) * 1e-10):
                conflicts.append(item)
                continue
            found[item] = record
    for item in set(conflicts):
        found.pop(item, None)
    if all(key in found for key in ['total_assets', 'total_liabilities', 'total_equity']):
        error = abs(found['total_assets']['value'] - found['total_liabilities']['value'] - found['total_equity']['value'])
        if error > max(1000000, abs(found['total_assets']['value']) * 1e-6):
            raise ValueError('合并资产负债表不平衡，拒绝该提取结果')
    return {'items': found, 'conflictingItems': sorted(set(conflicts))}


def statement_layout_pages(source):
    """先定位正式报表页，再提取布局；避免逐页解析数百页附注。"""
    document = pypdfium2.PdfDocument(str(source))
    count = len(document)
    selected = {0}
    try:
        for index in range(count):
            page = document[index]
            text_page = page.get_textpage()
            try:
                text = text_page.get_text_range()
            finally:
                text_page.close()
                page.close()
            if any(HEADING.fullmatch(re.sub(r'\s+', '', line)) for line in text.splitlines()):
                selected.update(range(index, min(count, index + 4)))
    finally:
        document.close()
    reader = PdfReader(source)
    pages = [''] * count
    for index in sorted(selected):
        pages[index] = reader.pages[index].extract_text(extraction_mode='layout') or ''
    return pages


def main(code=None):
    base = DATA / 'raw/financials/cninfo-originals'
    sources, failures = [], []
    folders = [base / code] if code else sorted(path for path in base.iterdir() if path.is_dir())
    for folder in folders:
        manifest_path = folder / 'manifest.json'
        if not manifest_path.exists():
            continue
        manifest = read(manifest_path)
        for report in manifest['reports']:
            if not report.get('pdfCollected'):
                continue
            source = ROOT / report['file']
            if sha256(source) != report['sha256']:
                raise ValueError('原公告PDF指纹改变')
            output = DATA / 'derived/original-financial-tables' / folder.name / (report['announcementId'] + '.json')
            try:
                parser_hash = sha256(__import__('pathlib').Path(__file__))
                if output.exists() and read(output).get('parserSha256') == parser_hash:
                    record = read(output)
                    if record['pdfSha256'] != report['sha256']:
                        raise ValueError('提取缓存原公告身份冲突')
                else:
                    pages = statement_layout_pages(source)
                    year, quarter = int(report['period'][:4]), int(report['period'][-1])
                    result = parse_pages(pages, year, quarter)
                    record = {'schema': 'mquant-original-financial-table.v1', 'code': folder.name, 'period': report['period'], 'parserSha256': parser_hash,
                              'publishedDate': report['publishedDate'], 'announcementId': report['announcementId'], 'pdfFile': report['file'],
                              'pdfSha256': report['sha256'], **result, 'status': 'partial_original_table_extraction',
                              'strategyIndicatorsComplete': False, 'backtestExecuted': False,
                              'requiresOriginalComparison': report.get('requiresOriginalComparison', False),
                              'alternateOriginals': report.get('alternateOriginals', [])}
                    atomic(output, record)
                sources.append({'code': folder.name, 'period': report['period'], 'file': output.relative_to(ROOT).as_posix(),
                                'sha256': sha256(output), 'items': len(record['items'])})
                print(json.dumps({'phase': 'original_table_extraction', **{key: sources[-1][key] for key in ['code', 'period', 'items']}}), flush=True)
            except Exception as error:
                failures.append({'code': folder.name, 'period': report['period'], 'message': str(error)})
                print(json.dumps({'phase': 'extraction_failure', **failures[-1]}), flush=True)
    atomic(DATA / 'original-financial-table-extraction-manifest.json', {'schema': 'mquant-original-financial-extraction.v1',
           'status': 'partial', 'sources': sources, 'failures': failures, 'strategyIndicatorsComplete': False, 'backtestExecuted': False})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--code')
    parser.add_argument('--follow-downloads', action='store_true', help='同时提取已发布PDF清单；下载有新进展时继续扫描')
    args = parser.parse_args()
    if not args.follow_downloads:
        main(args.code)
    else:
        manifest_path = DATA / 'cninfo-original-pdfs-manifest.json'
        previous, idle_since = None, time.monotonic()
        while True:
            identity = sha256(manifest_path) if manifest_path.exists() else None
            manifest = read(manifest_path) if identity else {}
            if identity != previous:
                main(args.code)
                previous, idle_since = identity, time.monotonic()
                print(json.dumps({'phase': 'financial_extraction_pass_completed', 'downloadStatus': manifest.get('status'),
                                  'downloadedSecurities': len(manifest.get('sources', [])), 'strategyIndicatorsComplete': False}), flush=True)
                # 如果扫描期间新增文件/清单，再次扫描后才可以结束。
                if manifest.get('status') == 'original_pdfs_collected' and sha256(manifest_path) == identity:
                    break
            elif manifest.get('status') == 'incomplete':
                raise SystemExit('财报下载存在来源失败；已提取可用文件，等待补采后重新接续')
            elif time.monotonic() - idle_since > 1800:
                raise SystemExit('财报下载清单30分钟未更新；停止等待，已提取结果保留')
            time.sleep(30)
