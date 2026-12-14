"""保存中证官方历史调样公告及原始附件，供逐日成分重建；不运行回测。"""
from __future__ import annotations

import argparse
import hashlib
import json
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse

import requests

ROOT = Path(__file__).resolve().parents[1]
BASE = 'https://www.csindex.com.cn/csindex-home/'


def atomic(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False), encoding='utf-8')
    temporary.replace(path)


def query(path, *, endpoint, parameters, method='GET'):
    if path.exists():
        record = json.loads(path.read_text(encoding='utf-8'))
        if record['parameters'] != parameters or record['endpoint'] != endpoint:
            raise ValueError('公告缓存查询身份冲突')
        return record['response']
    response = requests.request(method, BASE + endpoint, **({'json': parameters} if method == 'POST' else {'params': parameters}), headers={'User-Agent': 'Mozilla/5.0'}, timeout=(5, 20))
    response.raise_for_status()
    payload = response.json()
    if str(payload.get('code')) != '200' or payload.get('success') is not True:
        raise ValueError('中证官方接口没有成功返回：' + str(payload.get('msg')))
    atomic(path, {'endpoint': endpoint, 'parameters': parameters, 'source': response.url, 'retrievedAt': datetime.now(timezone.utc).isoformat(), 'response': payload})
    time.sleep(1)
    return payload


def collect(output, earliest='2023-01-01'):
    directory = output / 'raw/csi-membership'
    articles, pages = {}, []
    for index in ['000300', '000905']:
        received, total = 0, None
        for page in range(1, 100):
            parameters = {'page': {'desc': '', 'key': '', 'page': page, 'rows': 40, 'sortBy': ''}, 'indexCode': index}
            path = directory / 'lists' / f'{index}-{page:03d}.json'
            payload = query(path, endpoint='announcement/queryAnnouncementByVo', parameters=parameters, method='POST')
            if total is None:
                total = payload['total']
            if payload['total'] != total:
                raise ValueError('公告分页总数改变，须核对来源版本')
            rows = payload['data']
            if not isinstance(rows, list) or not rows:
                raise ValueError('公告分页中断')
            received += len(rows)
            pages.append({'indexCode': index, 'file': path.relative_to(output).as_posix(), 'sha256': hashlib.sha256(path.read_bytes()).hexdigest(), 'firstDate': rows[0]['publishDate'], 'lastDate': rows[-1]['publishDate'], 'returnedRows': len(rows), 'totalArticles': total})
            for row in rows:
                if row['publishDate'] < earliest:
                    continue
                if '调整' in row.get('title', '') or row.get('theme') == '指数调样':
                    articles.setdefault(str(row['id']), {**row, 'queriedIndexes': []})['queriedIndexes'].append(index)
            print(json.dumps({'phase': 'official_membership_announcements', 'index': index, 'page': page, 'oldestDate': rows[-1]['publishDate'], 'adjustmentArticles': len(articles)}), flush=True)
            if received >= total or min(row['publishDate'] for row in rows) <= earliest:
                break
    # 官方“关联指数”标签存在漏标（实测缺2023年6月调样）。再按名称与年份独立检索，取并集。
    for index, keyword in [('000300', '沪深300'), ('000905', '中证500')]:
        for year in range(int(earliest[:4]), datetime.now(timezone.utc).year + 1):
            received, total = 0, None
            for page in range(1, 100):
                parameters = {'page': {'desc': '', 'key': '', 'page': page, 'rows': 40, 'sortBy': ''}, 'searchInput': keyword, 'startDate': f'{year}-01-01', 'endDate': f'{year}-12-31'}
                path = directory / 'lists' / f'search-{index}-{year}-{page:03d}.json'
                payload = query(path, endpoint='announcement/queryAnnouncementByVo', parameters=parameters, method='POST')
                if total is None:
                    total = payload['total']
                if payload['total'] != total:
                    raise ValueError('名称检索公告分页总数改变')
                rows = payload['data'] or []
                if not rows and total:
                    raise ValueError('名称检索公告分页中断')
                received += len(rows)
                pages.append({'indexCode': index, 'query': 'name_and_year', 'file': path.relative_to(output).as_posix(), 'sha256': hashlib.sha256(path.read_bytes()).hexdigest(), 'returnedRows': len(rows), 'totalArticles': total})
                for row in rows:
                    if row['publishDate'] < earliest:
                        continue
                    if '调整' in row.get('title', '') or row.get('theme') == '指数调样':
                        item = articles.setdefault(str(row['id']), {**row, 'queriedIndexes': []})
                        if index not in item['queriedIndexes']:
                            item['queriedIndexes'].append(index)
                print(json.dumps({'phase': 'official_membership_name_search', 'index': index, 'year': year, 'page': page, 'adjustmentArticles': len(articles)}), flush=True)
                if received >= total:
                    break
    collected = []
    for aid, row in sorted(articles.items(), key=lambda item: (item[1]['publishDate'], item[0])):
        path = directory / 'articles' / (aid + '.json')
        payload = query(path, endpoint='announcement/queryAnnouncementById', parameters={'id': int(aid)})
        article = payload['data']
        if str(article.get('id')) != aid or article.get('publishDate') != row['publishDate']:
            raise ValueError('公告身份或发布日期冲突')
        attachments = []
        for attachment in article.get('enclosureList') or []:
            url = attachment['fileUrl']
            parsed = urlparse(url)
            if parsed.scheme != 'https' or parsed.netloc != 'oss-ch.csindex.com.cn':
                raise ValueError('公告附件并非中证官方HTTPS来源，须人工核对')
            suffix = Path(parsed.path).suffix.lower()
            if suffix not in ['.pdf', '.xls', '.xlsx', '.doc', '.docx']:
                raise ValueError('公告附件格式待适配：' + suffix)
            target = directory / 'attachments' / (aid + '-' + str(attachment['id']) + suffix)
            if not target.exists():
                download_url = url.replace('%2F', '/').replace('%2f', '/')
                response = requests.get(download_url, headers={'User-Agent': 'Mozilla/5.0'}, timeout=(5, 30))
                response.raise_for_status()
                if not response.content:
                    raise ValueError('公告附件为空')
                target.parent.mkdir(parents=True, exist_ok=True)
                temporary = target.with_suffix(target.suffix + '.tmp')
                temporary.write_bytes(response.content)
                temporary.replace(target)
                time.sleep(1)
            attachments.append({'file': target.relative_to(output).as_posix(), 'sha256': hashlib.sha256(target.read_bytes()).hexdigest(), 'source': url, 'name': attachment['fileName']})
        collected.append({'id': aid, 'title': article['title'], 'publishDate': article['publishDate'], 'indexes': row['queriedIndexes'], 'file': path.relative_to(output).as_posix(), 'sha256': hashlib.sha256(path.read_bytes()).hexdigest(), 'attachments': attachments})
        atomic(directory / 'progress.json', {'phase': 'official_membership_attachments', 'processed': len(collected), 'total': len(articles), 'lastId': aid})
        print(json.dumps({'phase': 'official_membership_attachments', 'processed': len(collected), 'total': len(articles), 'id': aid}), flush=True)
    result = {'schema': 'mquant-official-membership-sources.v1', 'status': 'raw_sources_collected_not_reconstructed', 'earliestAnnouncementDate': earliest, 'listPages': pages, 'articles': collected, 'backtestExecuted': False}
    atomic(output / 'csi-membership-sources.json', result)
    return {'phase': 'raw_membership_sources_complete', 'articles': len(collected), 'attachments': sum(len(row['attachments']) for row in collected)}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=ROOT / 'outputs/strategy-pool-data')
    parser.add_argument('--earliest', default='2023-01-01')
    args = parser.parse_args()
    print(json.dumps(collect(args.output, args.earliest), ensure_ascii=False), flush=True)
