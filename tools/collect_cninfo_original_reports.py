"""为财务策略归档巨潮原始定期报告索引和PDF，按证券可恢复；不采用后来重述值。"""
from __future__ import annotations

import argparse
import json
import re
import time
from datetime import datetime, timezone, timedelta

import requests

from strategy_pool_history import ROOT, DATA, read, sha256, symbol_aliases
from prepare_ohlcv_pool_backtests import atomic

CATEGORY = 'category_ndbg_szsh;category_bndbg_szsh;category_yjdbg_szsh;category_sjdbg_szsh;'


def report_period(title):
    title = re.sub('<[^>]+>', '', title).replace(' ', '')
    match = re.search(r'(20\d{2})年?(第一季度|一季度|半年度|半年|第三季度|三季度|年度)报告', title)
    if not match or any(word in title for word in ['英文', '摘要', '关于', '取消', '审计', '社会责任', 'H股公告']):
        return None
    quarter = {'第一季度': 1, '一季度': 1, '半年度': 2, '半年': 2, '第三季度': 3, '三季度': 3, '年度': 4}[match[2]]
    return match[1] + 'Q' + str(quarter)


def main(download=False, limit=None):
    base = DATA / 'raw/financials/cninfo-originals'
    base.mkdir(parents=True, exist_ok=True)
    session = requests.Session()
    aliases = symbol_aliases()
    canonical = lambda code: aliases.get(code, code)
    headers = {'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.cninfo.com.cn/'}
    mapping = base / 'stock-list.json'
    if not mapping.exists():
        response = session.get('https://www.cninfo.com.cn/new/data/szse_stock.json', headers=headers, timeout=(5, 25))
        response.raise_for_status()
        atomic(mapping, response.json())
        time.sleep(1)
    orgs = {row['code']: row['orgId'] for row in read(mapping)['stockList']}
    membership = read(DATA / 'memberships/000300.json')['memberships']
    codes = sorted({code for members in membership.values() for code in members})
    if limit:
        codes = codes[:limit]
    sources, failures, consecutive = [], [], 0
    for offset, code in enumerate(codes):
        try:
            if code not in orgs:
                raise ValueError('官方证券机构映射缺失')
            directory = base / code
            directory.mkdir(parents=True, exist_ok=True)
            records, total = [], None
            page_sources = []
            for page in range(1, 50):
                parameters = {'pageNum': page, 'pageSize': 30, 'column': 'sse' if code.startswith('6') else 'szse',
                              'tabName': 'fulltext', 'stock': code + ',' + orgs[code], 'category': CATEGORY,
                              'seDate': '2021-01-01~2025-12-31', 'isHLtitle': 'false'}
                path = directory / f'index-30-{page:03d}.json'
                if path.exists():
                    record = read(path)
                    if record['parameters'] != parameters:
                        raise ValueError('原公告索引缓存查询身份冲突')
                else:
                    response = session.post('https://www.cninfo.com.cn/new/hisAnnouncement/query', data=parameters, headers=headers, timeout=(5, 25))
                    response.raise_for_status()
                    value = response.json()
                    if not isinstance(value.get('announcements'), list) or not isinstance(value.get('totalAnnouncement'), int):
                        raise ValueError('官方原公告未完整返回分页')
                    record = {'parameters': parameters, 'source': response.url, 'retrievedAt': datetime.now(timezone.utc).isoformat(), 'response': value}
                    atomic(path, record)
                    time.sleep(1)
                result = record['response']
                if total is None:
                    total = result['totalAnnouncement']
                if total != result['totalAnnouncement']:
                    raise ValueError('官方原公告分页总数改变')
                rows = result['announcements']
                if any(canonical(row['secCode']) != canonical(code) for row in rows):
                    raise ValueError('官方原公告证券身份不符')
                records.extend(rows)
                page_sources.append({'file': path.relative_to(ROOT).as_posix(), 'sha256': sha256(path)})
                if len(records) >= total:
                    break
                if not rows:
                    raise ValueError('官方原公告分页提前结束')
            if len(records) != total or len({row['announcementId'] for row in records}) != total:
                raise ValueError('官方原公告分页总数或唯一身份不符')
            grouped = {}
            for row in records:
                period = report_period(row['announcementTitle'])
                if period:
                    grouped.setdefault(period, []).append(row)
            reports = []
            for period, versions in sorted(grouped.items()):
                original = [row for row in versions if not any(word in row['announcementTitle'] for word in ['更正', '修订', '更新', '补充'])]
                if not original:
                    continue
                first_stamp = min(row['announcementTime'] for row in original)
                first = [row for row in original if row['announcementTime'] == first_stamp]
                first = [row for row in first if '正文' not in row['announcementTitle']] or first
                unique_first = {row['adjunctUrl']: row for row in first}
                first = sorted(unique_first.values(), key=lambda row: row['announcementId'])
                row = first[0]
                adjunct = row['adjunctUrl']
                if not re.fullmatch(r'finalpage/\d{4}-\d{2}-\d{2}/\d+\.[Pp][Dd][Ff]', adjunct):
                    raise ValueError('原公告PDF路径无效')
                url = 'https://static.cninfo.com.cn/' + adjunct
                path = directory / (period + '-' + row['announcementId'] + '.pdf')
                if download and not path.exists():
                    response = session.get(url, headers=headers, timeout=(5, 45))
                    response.raise_for_status()
                    if not response.content.startswith(b'%PDF'):
                        raise ValueError('原公告下载并非PDF')
                    temporary = path.with_suffix('.tmp')
                    temporary.write_bytes(response.content)
                    temporary.replace(path)
                    time.sleep(1)
                item = {'period': period, 'announcementId': row['announcementId'], 'title': row['announcementTitle'],
                        'publishedDate': datetime.fromtimestamp(first_stamp / 1000, tz=timezone(timedelta(hours=8))).date().isoformat(),
                        'source': url, 'versions': [{'id': version['announcementId'], 'title': version['announcementTitle'], 'announcementTime': version['announcementTime']} for version in versions],
                        'pdfCollected': path.exists()}
                if path.exists():
                    item.update(file=path.relative_to(ROOT).as_posix(), sha256=sha256(path))
                item['requiresOriginalComparison'] = len(first) > 1
                item['alternateOriginals'] = []
                for alternate in first[1:]:
                    alternate_path = directory / (period + '-' + alternate['announcementId'] + '.pdf')
                    alternate_url = 'https://static.cninfo.com.cn/' + alternate['adjunctUrl']
                    if not re.fullmatch(r'finalpage/\d{4}-\d{2}-\d{2}/\d+\.[Pp][Dd][Ff]', alternate['adjunctUrl']):
                        raise ValueError('同日首次披露备选PDF路径无效')
                    if download and not alternate_path.exists():
                        response = session.get(alternate_url, headers=headers, timeout=(5, 45))
                        response.raise_for_status()
                        if not response.content.startswith(b'%PDF'):
                            raise ValueError('同日首次披露备选不是PDF')
                        temporary = alternate_path.with_suffix('.tmp')
                        temporary.write_bytes(response.content)
                        temporary.replace(alternate_path)
                        time.sleep(1)
                    alternative_item = {'announcementId': alternate['announcementId'], 'source': alternate_url,
                                        'title': alternate['announcementTitle'], 'pdfCollected': alternate_path.exists()}
                    if alternate_path.exists():
                        alternative_item.update(file=alternate_path.relative_to(ROOT).as_posix(), sha256=sha256(alternate_path))
                    item['alternateOriginals'].append(alternative_item)
                reports.append(item)
            item = {'code': code, 'indexRows': len(records), 'indexSources': page_sources, 'reports': reports}
            atomic(directory / 'manifest.json', item)
            sources.append(item)
            consecutive = 0
            print(json.dumps({'phase': 'cninfo_original_reports', 'processed': offset + 1, 'total': len(codes), 'code': code,
                              'reports': len(reports), 'pdfs': sum(row['pdfCollected'] for row in reports)}), flush=True)
        except Exception as error:
            failures.append({'code': code, 'message': str(error)})
            consecutive += 1
            print(json.dumps({'phase': 'source_failure', 'code': code, 'message': str(error)}), flush=True)
            time.sleep(1)
        manifest = {'schema': 'mquant-cninfo-original-reports.v1', 'status': 'collecting', 'targetSecurities': len(codes), 'sources': sources,
                    'failures': failures, 'historicalValuesExtracted': False, 'backtestExecuted': False}
        manifest_name = 'cninfo-original-pdfs-manifest.json' if download else 'cninfo-original-reports-manifest.json'
        atomic(DATA / manifest_name, manifest)
        if consecutive >= 3:
            raise SystemExit('连续3次来源失败，断路并保留缓存')
    manifest['status'] = 'original_pdfs_collected' if download and not failures else 'original_indexes_collected' if not failures else 'incomplete'
    atomic(DATA / manifest_name, manifest)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--download', action='store_true')
    parser.add_argument('--limit', type=int)
    args = parser.parse_args()
    main(args.download, args.limit)
