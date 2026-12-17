"""按公告日期分页保存公开历史财务原始数据；不改写为聚宽字段，不执行回测。"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import time
from datetime import datetime, timezone
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parents[1]
REPORTS = {'indicators': 'RPT_F10_FINANCE_MAINFINADATA', 'income': 'RPT_DMSK_FN_INCOME', 'cashflow': 'RPT_DMSK_FN_CASHFLOW', 'balance': 'RPT_DMSK_FN_BALANCE', 'equity': 'RPT_F10_EH_EQUITY'}


def atomic(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + '.tmp')
    data = json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')
    temporary.write_bytes(gzip.compress(data, compresslevel=5) if path.suffix == '.gz' else data)
    temporary.replace(path)


def collect(kind, output, start, end, codes=None, batch_name=None, provider='web'):
    directory = output / 'raw/financials' / kind / f'{start}_{end}'
    if batch_name:
        directory /= batch_name
    if provider != 'web':
        directory /= provider
    date_filter = f"(END_DATE<='{end}')" if kind == 'equity' else f"(NOTICE_DATE>='{start}')(NOTICE_DATE<='{end}')"
    code_filter = '(SECURITY_CODE in (' + ','.join('"' + code + '"' for code in codes) + '))' if codes else ''
    common = {'reportName': REPORTS[kind], 'columns': 'ALL', 'filter': code_filter + date_filter, 'pageSize': 200 if kind == 'indicators' else 500,
              'sortColumns': 'END_DATE,SECURITY_CODE' if kind == 'equity' else 'NOTICE_DATE,SECURITY_CODE,REPORT_DATE', 'sortTypes': '1,1' if kind == 'equity' else '1,1,1', 'source': 'WEB', 'client': 'WEB'}
    endpoint = 'https://datacenter-web.eastmoney.com/api/data/v1/get'
    if provider == 'f10':
        if kind != 'indicators' or not codes:
            raise ValueError('F10入口仅用于明确证券的历史财务指标')
        endpoint = 'https://datacenter.eastmoney.com/securities/api/data/get'
        securities = [code + ('.SH' if code.startswith('6') else '.SZ') for code in codes]
        common = {'type': REPORTS[kind], 'sty': 'APP_F10_MAINFINADATA', 'quoteColumns': '',
                  'filter': '(SECUCODE in (' + ','.join('"' + code + '"' for code in securities) + '))' + date_filter,
                  'ps': 200, 'sr': '1,1,1', 'st': 'NOTICE_DATE,SECURITY_CODE,REPORT_DATE', 'source': 'HSF10', 'client': 'PC'}
    expected = pages = None
    received = 0
    sources, symbols, notices, seen = [], set(), [], set()
    missing = {}
    for page in range(1, 10001):
        target = directory / f'{page:05d}.json.gz'
        parameters = {**common, ('p' if provider == 'f10' else 'pageNumber'): page}
        if target.exists():
            with gzip.open(target, 'rt', encoding='utf-8') as stream:
                record = json.load(stream)
            if record.get('parameters') != parameters:
                raise ValueError('财务缓存查询身份冲突')
        else:
            response = requests.get(endpoint, params=parameters, headers={'User-Agent': 'Mozilla/5.0'}, timeout=(5, 20))
            response.raise_for_status()
            value = response.json()
            if value.get('success') is not True or not isinstance((value.get('result') or {}).get('data'), list):
                raise ValueError('财务来源没有完整返回分页数据：' + str(value.get('message')))
            record = {'schema': 'mquant-public-financial-page.v1', 'parameters': parameters, 'source': response.url,
                      'retrievedAt': datetime.now(timezone.utc).isoformat(), 'response': value}
            atomic(target, record)
            time.sleep(1)
        payload = record['response']
        if payload.get('success') is not True:
            raise ValueError('缓存包含失败回包')
        result = payload['result']
        if expected is None:
            expected, pages = int(result['count']), int(result['pages'])
        if int(result['count']) != expected or int(result['pages']) != pages:
            raise ValueError('财务分页来源计数改变，请核对版本后再冻结')
        rows = result['data']
        if page < pages and len(rows) != common.get('pageSize', common.get('ps')):
            raise ValueError('非末页财务记录缺失')
        for row in rows:
            code = row.get('SECURITY_CODE')
            day = str(row.get('END_DATE') if kind == 'equity' else row.get('NOTICE_DATE') or '')[:10]
            if not isinstance(code, str) or len(code) != 6 or not code.isdigit() or not ('1900-01-01' if kind == 'equity' else start) <= day <= end or codes and code not in codes:
                raise ValueError('财务证券身份或公告日期不在本次查询范围')
            key = hashlib.sha256(json.dumps(row, sort_keys=True, ensure_ascii=False).encode('utf-8')).hexdigest()
            if key in seen:
                raise ValueError('财务分页包含重复版本，不能直接当作完整输入')
            seen.add(key)
            symbols.add(code)
            notices.append(day)
            for name, value in row.items():
                if value is None:
                    missing[name] = missing.get(name, 0) + 1
        received += len(rows)
        sources.append({'file': target.relative_to(output).as_posix(), 'sha256': hashlib.sha256(target.read_bytes()).hexdigest(), 'rows': len(rows)})
        atomic(directory / 'progress.json', {'state': 'collecting', 'kind': kind, 'page': page, 'pages': pages, 'receivedRows': received, 'expectedRows': expected, 'symbols': len(symbols)})
        print(json.dumps({'phase': 'public_financial_input', 'kind': kind, 'batch': batch_name, 'page': page, 'pages': pages, 'rows': received, 'symbols': len(symbols)}), flush=True)
        if page == pages:
            break
    if received != expected:
        raise ValueError('财务分页总数不一致，拒绝标记完整')
    result = {'schema': 'mquant-public-financial-manifest.v1', 'kind': kind, 'status': 'complete_source_pagination', 'requestedNoticeRange': {'start': start, 'end': end},
              'provider': 'Eastmoney', 'reportName': REPORTS[kind], 'pages': pages, 'rows': received, 'symbols': sorted(symbols),
              'firstNoticeDate': min(notices), 'lastNoticeDate': max(notices), 'nullFieldCounts': missing, 'sources': sources,
              'originalProviderFieldsPreserved': True, 'joinquantFieldEquivalenceVerified': False, 'historicalRestatementVersionsVerified': False,
              'backtestExecuted': False}
    atomic(directory / 'manifest.json' if batch_name else output / f'financial-{kind}-manifest.json', result)
    return {key: result[key] for key in ['kind', 'status', 'pages', 'rows', 'firstNoticeDate', 'lastNoticeDate']}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--kind', choices=REPORTS, default='indicators')
    parser.add_argument('--start', default='2021-01-01')
    parser.add_argument('--end', default='2025-12-31')
    parser.add_argument('--output', type=Path, default=ROOT / 'outputs/strategy-pool-data')
    parser.add_argument('--strategy-pools', action='store_true', help='按已核验历史成分的证券并集分批采集，避免无界全表请求')
    parser.add_argument('--provider', choices=['web', 'f10'], default='web')
    args = parser.parse_args()
    if args.strategy_pools:
        codes = set()
        for path in (args.output / 'memberships').glob('*.json'):
            data = json.loads(path.read_text(encoding='utf-8'))
            codes.update(code for members in data['memberships'].values() for code in members)
        if not codes:
            raise SystemExit('未找到已核验历史成员，拒绝使用当前名单缩小目标范围')
        codes = sorted(codes)
        batches = []
        for offset in range(0, len(codes), 40):
            batch = f'batch-{offset // 40:04d}'
            batches.append(collect(args.kind, args.output, args.start, args.end, codes[offset:offset + 40], batch, args.provider))
        atomic(args.output / f'financial-{args.kind}-batches.json', {'schema': 'mquant-public-financial-batches.v1', 'kind': args.kind, 'securities': codes, 'batches': batches, 'backtestExecuted': False})
    else:
        print(json.dumps(collect(args.kind, args.output, args.start, args.end), ensure_ascii=False), flush=True)
