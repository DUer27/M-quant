"""从官方调样记录与完整观测名单重建三年历史成分，交叉核对后才发布。"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sqlite3
import sys
from bisect import bisect_right
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'outputs/strategy-pool-data/dependencies'))
import pandas as pd
import pdfplumber
from bs4 import BeautifulSoup

NAMES = {'000300': '沪深300', '000905': '中证500'}


def read(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def atomic(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False), encoding='utf-8')
    temporary.replace(path)


def code(value):
    text = str(value).strip().removesuffix('.0')
    return text.zfill(6) if text.isdigit() and len(text) <= 6 else None


def pdf_changes(path):
    changes = {index: {'removed': [], 'added': []} for index in NAMES}
    current = None
    with pdfplumber.open(path) as document:
        for page in document.pages:
            for raw in (page.extract_text() or '').splitlines():
                line = re.sub(r'\s+', '', raw)
                if '指数样本调整名单' in line:
                    current = next((index for index, name in NAMES.items() if line.startswith(name + '指数样本调整名单')), None)
                elif '备选名单' in line or '候选名单' in line:
                    current = None
                elif current:
                    codes = re.findall(r'(?<!\d)\d{6}(?!\d)', raw)
                    if codes:
                        if len(codes) != 2:
                            raise ValueError(f'{path.name} 表格行证券代码不是调出/调入两列：{raw}')
                        changes[current]['removed'].append(codes[0])
                        changes[current]['added'].append(codes[1])
    return changes


def excel_changes(path):
    changes = {index: {'removed': [], 'added': []} for index in NAMES}
    for sheet, frame in pd.read_excel(path, sheet_name=None, header=None, dtype=str).items():
        rows = frame.fillna('').values.tolist()
        side = 'removed' if sheet == '调出' else 'added' if sheet == '调入' else None
        if side:
            for row in rows[1:]:
                index = code(row[0])
                if index in changes and code(row[2]):
                    changes[index][side].append(code(row[2]))
            continue
        if sheet == '备选名单':
            continue
        header = next((row for row in rows[:5] if '调出' in row and '调入' in row), None)
        if header is None:
            raise ValueError('未知调样Excel表头：' + path.name)
        removed_start, added_start = header.index('调出'), header.index('调入')
        for row in rows:
            index = code(row[0])
            if index not in changes:
                continue
            for key, start, end in [('removed', removed_start, added_start), ('added', added_start, len(row))]:
                for position in range(start, end, 2):
                    value = code(row[position])
                    if value:
                        changes[index][key].append(value)
    return changes


def applies(event, day):
    boundary = event['boundary']
    if boundary['kind'] == 'after_close':
        return day > boundary['date']
    if boundary['kind'] == 'date':
        return day >= boundary['date']
    if day < boundary['after']:
        return False
    if day >= boundary['noLaterThan']:
        return True
    raise ValueError('请求日期落在尚未确证的条件生效区间内')


def change(members, event, reverse=False):
    before, after = (set(event['added']), set(event['removed'])) if reverse else (set(event['removed']), set(event['added']))
    if event.get('conditionalOnMembership') and not members & (before | after):
        return members
    if not before <= members or members & after:
        raise ValueError(json.dumps({'code': 'MEMBERSHIP_EVENT_CONFLICT', 'article': event['articleId'], 'index': event['index'], 'reverse': reverse,
                                     'missingBefore': sorted(before - members), 'alreadyAfter': sorted(members & after)}, ensure_ascii=False))
    result = members - before | after
    if len(result) != (300 if event['index'] == '000300' else 500):
        raise ValueError('调样后成分数量不是固定300/500只')
    return result


def rebuild(output, calendar_start='2022-12-30', membership_folder='memberships'):
    manifest = read(output / 'csi-membership-sources.json')
    annual = read(ROOT / 'outputs/long-backtest/latest-snapshot.json')
    database = ROOT / 'outputs/long-backtest/snapshots' / annual['snapshotId'] / 'data.sqlite'
    with sqlite3.connect(database.as_uri() + '?mode=ro', uri=True) as connection:
        calendar = [row[0] for row in connection.execute("SELECT date FROM calendar WHERE date BETWEEN ? AND '2025-12-31' ORDER BY date", (calendar_start,))]
        delistings = dict(connection.execute('SELECT code,out_date FROM securities WHERE out_date IS NOT NULL'))
    observations = {}
    for path in sorted((ROOT / 'outputs/sources/joinquant/inbox/csi500_lcr_slices').glob('*.json')):
        for row in read(path).get('factor_rows', []):
            observations.setdefault(row['date'], set()).add(row['code'].split('.')[0])
    anchor500date = min(observations)
    anchor300file = ROOT / 'outputs/core-backtest/preparation/membership/2026-11-02.json'
    anchor300record = read(anchor300file)
    anchor300 = {row['code'].split('.')[-1] for row in anchor300record['rows']}
    anchors = {'000300': {'date': '2026-11-02', 'members': anchor300, 'source': str(anchor300file.relative_to(ROOT)).replace('\\', '/')},
               '000905': {'date': anchor500date, 'members': observations[anchor500date], 'source': 'JoinQuant original complete historical 500-member factor slice'}}
    events, articles = [], []
    for item in manifest['articles']:
        article = read(output / item['file'])['response']['data']
        if not item['attachments']:
            continue  # 无附件的新闻摘要由相应正式公告覆盖，不重复应用。
        text = re.sub(r'\s+', '', BeautifulSoup(article['content'], 'html.parser').get_text('', strip=True))
        changes = {index: {'removed': [], 'added': []} for index in NAMES}
        for attachment in item['attachments']:
            path = output / attachment['file']
            if hashlib.sha256(path.read_bytes()).hexdigest() != attachment['sha256']:
                raise ValueError('官方附件SHA不匹配')
            parsed = pdf_changes(path) if path.suffix == '.pdf' else excel_changes(path)
            for index in NAMES:
                for side in ['removed', 'added']:
                    changes[index][side].extend(parsed[index][side])
        for index, values in changes.items():
            removed, added = set(values['removed']), set(values['added'])
            unchanged = removed & added
            removed, added = removed - unchanged, added - unchanged
            if not removed and not added:
                continue
            if len(removed) != len(added):
                raise ValueError('调样移入移出数量不匹配：' + item['id'])
            expected = re.search(re.escape(NAMES[index]) + r'指数更换(\d+)只', text)
            if expected and int(expected.group(1)) != len(removed):
                raise ValueError('附件提取数量不等于公告正文明确的调样数量')
            date_match = re.search(r'(20\d{2})年(\d{1,2})月(\d{1,2})日收市后', text)
            if date_match:
                boundary = {'kind': 'after_close', 'date': '-'.join([date_match[1], date_match[2].zfill(2), date_match[3].zfill(2)])}
            elif '退市日' in text:
                dates = {delistings[stock] for stock in removed if delistings.get(stock)}
                if len(dates) == 1 and len([stock for stock in removed if delistings.get(stock)]) == len(removed):
                    boundary = {'kind': 'date', 'date': next(iter(dates)), 'evidence': {'annualSnapshotId': annual['snapshotId'], 'delistedCodes': sorted(removed)}}
                elif item['publishDate'] > '2025-12-31' and item['publishDate'] < anchors[index]['date']:
                    boundary = {'kind': 'bounded_outside_requested_period', 'after': item['publishDate'], 'noLaterThan': anchors[index]['date'], 'evidence': 'conditional delisting announcement + complete later observed membership; no target date lies in uncertain interval'}
                else:
                    raise ValueError('条件调样缺少确证退市生效日期：' + item['id'])
            else:
                raise ValueError('未知调样生效日期格式：' + item['id'])
            events.append({'index': index, 'articleId': item['id'], 'publishDate': item['publishDate'], 'boundary': boundary, 'removed': sorted(removed), 'added': sorted(added), 'sources': [item['file'], *[row['file'] for row in item['attachments']]]})
        articles.append(item['id'])
    mapping_file = ROOT / 'outputs/long-backtest/pipeline/verified-symbol-mappings.csv'
    for alias in pd.read_csv(mapping_file, dtype=str).fillna('').to_dict('records'):
        if alias['exchange'] not in ['sh', 'sz'] or alias['verificationStatus'] != 'verified':
            continue
        source_date = re.search(r'/finalpage/(\d{4}-\d{2}-\d{2})/', alias['source'])
        for index in NAMES:
            events.append({'index': index, 'articleId': 'symbol:' + alias['oldCode'] + ':' + alias['newCode'], 'publishDate': source_date[1] if source_date else alias['effectiveDate'],
                           'boundary': {'kind': 'date', 'date': alias['effectiveDate']}, 'removed': [alias['oldCode']], 'added': [alias['newCode']],
                           'conditionalOnMembership': True, 'sources': [mapping_file.relative_to(ROOT).as_posix(), alias['source']]})
    result_manifests = []
    for index, anchor in anchors.items():
        relevant = sorted([event for event in events if event['index'] == index], key=lambda event: (event['boundary'].get('date', event['boundary'].get('after')), event['articleId']))
        members = set(anchor['members'])
        if len(members) != (300 if index == '000300' else 500):
            raise ValueError('重建基点名单数量错误')
        for event in reversed(relevant):
            if applies(event, anchor['date']) and not applies(event, calendar[0]):
                members = change(members, event, reverse=True)
        daily = {}
        last = calendar[0]
        for day in calendar:
            if day != last:
                for event in relevant:
                    if applies(event, day) and not applies(event, last):
                        members = change(members, event)
            daily[day] = sorted(members)
            last = day
        cross_checks = []
        if index == '000905':
            for day, observed in sorted(observations.items()):
                if day not in daily:
                    continue
                reconstructed = set(daily[day])
                if reconstructed != observed:
                    raise ValueError(json.dumps({'code': 'OBSERVED_MEMBERSHIP_MISMATCH', 'date': day, 'onlyObserved': sorted(observed - reconstructed), 'onlyReconstructed': sorted(reconstructed - observed)}, ensure_ascii=False))
                cross_checks.append({'date': day, 'count': len(observed), 'status': 'matched'})
        record = {'schema': 'mquant-historical-membership.v1', 'indexCode': index, 'period': {'start': '2023-01-01', 'end': '2025-12-31'}, 'baseDate': calendar[0], 'calendar': calendar,
                  'membershipPolicy': 'official_adjustments_reconstructed', 'anchor': {**anchor, 'members': sorted(anchor['members'])}, 'events': relevant, 'memberships': daily,
                  'audit': {'tradingDays': len(calendar) - 1, 'memberCount': len(members), 'originalObservationCrossChecks': cross_checks, 'usesLatestConstituentsAsHistorical': False,
                            'reconstruction': 'A complete observed set is reversed/advanced only using explicit official additions/removals; dates outside the requested period are retained as boundary evidence, not invented.'}}
        path = output / membership_folder / (index + '.json')
        atomic(path, record)
        result_manifests.append({'indexCode': index, 'file': path.relative_to(output).as_posix(), 'sha256': hashlib.sha256(path.read_bytes()).hexdigest(), 'tradingDays': len(calendar) - 1,
                                 'membersPerDay': len(members), 'uniqueSecurities': len(set().union(*(set(codes) for codes in daily.values()))), 'matchedOriginalObservations': len(cross_checks)})
    manifest_name = 'membership-manifest.json' if membership_folder == 'memberships' else membership_folder + '-manifest.json'
    atomic(output / manifest_name, {'schema': 'mquant-membership-manifest.v1', 'memberships': result_manifests, 'backtestExecuted': False})
    return result_manifests


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=ROOT / 'outputs/strategy-pool-data')
    parser.add_argument('--calendar-start', default='2022-12-30')
    parser.add_argument('--membership-folder', default='memberships')
    args = parser.parse_args()
    print(json.dumps(rebuild(args.output, args.calendar_start, args.membership_folder), ensure_ascii=False), flush=True)
