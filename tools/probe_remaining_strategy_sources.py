"""并行补查资金流缺日与公开分钟来源；仅保存原始证据，不发布策略输入或运行回测。"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / 'outputs/strategy-pool-data'
OUTPUT = ROOT / 'outputs/audits/parallel-data-fill-20261214'
MAX_BYTES = 4 * 1024 * 1024


def atomic(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding='utf-8')
    temporary.replace(path)


def fetch(identity, url, parameters=None):
    result = {'id': identity, 'requestedAt': datetime.now(timezone.utc).isoformat(), 'source': url}
    try:
        with requests.get(url, params=parameters, headers={'User-Agent': 'MQuant-Data-Audit/1.0',
                          'Referer': 'https://vip.stock.finance.sina.com.cn/'}, timeout=(6, 20), stream=True) as response:
            result.update(source=response.url, http=response.status_code)
            chunks, total = [], 0
            for chunk in response.iter_content(65536):
                total += len(chunk)
                if total > MAX_BYTES:
                    raise ValueError('来源超过4MiB探测上限，停止读取；未下载大数据包')
                chunks.append(chunk)
            raw = b''.join(chunks)
            target = OUTPUT / 'raw' / (identity + '.response')
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(raw)
            result.update(file=target.relative_to(ROOT).as_posix(), bytes=len(raw), sha256=hashlib.sha256(raw).hexdigest())
            response.raise_for_status()
            try:
                payload = json.loads(raw)
            except (ValueError, UnicodeDecodeError):
                payload = None
            return result, payload
    except Exception as error:
        result['error'] = str(error)
        return result, None


def fundflow():
    manifest = json.loads((DATA / 'sina-fundflow-manifest.json').read_text(encoding='utf-8-sig'))
    gaps = [(source['code'], day) for source in manifest['sources'] for day in source.get('missingTradingDates', [])]
    report = {'schema': 'mquant-fundflow-gap-probe.v1', 'status': 'running', 'originalMissingRows': len(gaps),
              'gapDates': sorted({day for _, day in gaps}), 'fieldEquivalenceVerified': False,
              'backtestExecuted': False, 'probes': [], 'candidateRecoveredRows': []}
    atomic(OUTPUT / 'fundflow.json', report)
    missing = {}
    for code, day in gaps:
        missing.setdefault(code, set()).add(day)
    # 先跨沪深、银行/非银行验证来源是否恢复，避免向已知缺失接口重复全量发起数百次请求。
    sample = list(dict.fromkeys([code for code in ['000001', '600000', '600519', '000333'] if code in missing]))
    if not sample:
        sample = list(missing)[:4]
    field_audit = {'schema': 'mquant-fundflow-field-audit.v1', 'securities': [],
                   'joinquantFieldEquivalenceVerified': False,
                   'requiredOriginalFields': ['net_pct_main', 'net_pct_xl', 'net_pct_l', 'net_pct_m', 'net_pct_s',
                                              'net_amount_main', 'net_amount_xl', 'net_amount_l', 'net_amount_m', 'net_amount_s'],
                   'blockedMappings': ['分单金额/股数阈值缺少已核对的来源定义', '主动买卖分类与聚宽是否一致未证明',
                                       '原始元金额不能直接作为万元字段', '净占比的分母及比例/百分数尺度需核对'],
                   'backtestExecuted': False}
    for code in sample:
        symbol = ('sh' if code.startswith('6') else 'sz') + code
        with gzip.open(DATA / 'raw/fundflow/sina' / (symbol + '.json.gz'), 'rt', encoding='utf-8') as stream:
            cached = json.load(stream)
        checked, mismatches, invalid, max_error = 0, 0, 0, 0.0
        for row in cached['rows']:
            if not '2023-01-01' <= row['opendate'] <= '2025-12-31':
                continue
            try:
                values = [float(row[key]) for key in ['netamount', 'r0_net', 'r1_net', 'r2_net', 'r3_net']]
                if not all(math.isfinite(value) for value in values):
                    raise ValueError('非有限金额')
                error = abs(values[0] - sum(values[1:]))
                checked += 1
                max_error = max(max_error, error)
                mismatches += error > max(.05, abs(values[0]) * 1e-8)
            except (KeyError, TypeError, ValueError):
                invalid += 1
        field_audit['securities'].append({'code': code, 'checkedRows': checked, 'netSumMismatchRows': mismatches,
                                          'invalidRows': invalid, 'maxNetSumErrorCNY': max_error})
    field_audit['note'] = '金额守恒只能核对供应商自身字段一致性，不能证明四档分单与聚宽的定义等价。'
    atomic(OUTPUT / 'fundflow-fields.json', field_audit)
    tasks = []
    endpoint = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.'
    for code in sample:
        symbol = ('sh' if code.startswith('6') else 'sz') + code
        for name, method, ascending in [('desc', 'ssl_qsfx_lscjfb', 0), ('asc', 'ssl_qsfx_lscjfb', 1),
                                        ('alternate', 'ssl_qsfx_zjlrqs', 0)]:
            tasks.append((code, name, method, {'page': 1, 'num': 10000, 'sort': 'opendate', 'asc': ascending, 'daima': symbol}))

    def probe(task):
        code, name, method, params = task
        result, rows = fetch('flow-' + code + '-' + name, endpoint + method, params)
        rows = rows if isinstance(rows, list) else []
        dates = [row.get('opendate') for row in rows if isinstance(row, dict)]
        found = [row for row in rows if isinstance(row, dict) and row.get('opendate') in missing[code]]
        result.update(code=code, rows=len(rows), firstDate=min(filter(None, dates), default=None),
                      lastDate=max(filter(None, dates), default=None), recoveredDates=[row['opendate'] for row in found])
        return result, found

    with ThreadPoolExecutor(max_workers=3) as executor:
        futures = [executor.submit(probe, task) for task in tasks]
        for future in as_completed(futures):
            result, found = future.result()
            report['probes'].append(result)
            for row in found:
                report['candidateRecoveredRows'].append({'code': result['code'], 'row': row, 'sourceEvidence': result['file']})
            atomic(OUTPUT / 'fundflow.json', report)
            print(json.dumps({'phase': 'fundflow_probe', **result}, ensure_ascii=False), flush=True)
    report['status'] = 'candidate_rows_require_validation' if report['candidateRecoveredRows'] else 'source_gap_still_blocked'
    report['finishedAt'] = datetime.now(timezone.utc).isoformat()
    report['note'] = '补查结果与原始文件独立保存。未证明分单阈值/主动买卖/单位与原聚宽字段等价，不发布正式输入。'
    atomic(OUTPUT / 'fundflow.json', report)


def minute():
    report = {'schema': 'mquant-minute-source-probe.v1', 'status': 'running', 'probes': [],
              'requestedRange': {'start': '2023-01-01', 'end': '2025-12-31'}, 'fullCoverageVerified': False,
              'backtestExecuted': False}
    atomic(OUTPUT / 'minute.json', report)
    jobs = [
        ('minute-eastmoney-2023', 'https://push2his.eastmoney.com/api/qt/stock/kline/get',
         {'secid': '1.600000', 'klt': 5, 'fqt': 0, 'beg': '20230101', 'end': '20231231',
          'fields1': 'f1,f2,f3,f4,f5,f6', 'fields2': 'f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61'}),
        ('minute-kaggle-search', 'https://www.kaggle.com/api/v1/datasets/list',
         {'search': 'china stock minute 2023 2024 2025', 'page': 1}),
        ('minute-huggingface-search', 'https://huggingface.co/api/datasets',
         {'search': 'china stock minute', 'limit': 20}),
        ('minute-github-search', 'https://api.github.com/search/repositories',
         {'q': 'A股 分钟 数据 2025', 'per_page': 10}),
        ('minute-github-search-english', 'https://api.github.com/search/repositories',
         {'q': 'china stock minute historical data', 'per_page': 10}),
        ('minute-github-search-broad', 'https://api.github.com/search/repositories',
         {'q': 'A股 分钟 数据', 'per_page': 15, 'sort': 'updated'}),
        ('minute-kaggle-search-broad', 'https://www.kaggle.com/api/v1/datasets/list',
         {'search': 'a share minute', 'page': 1}),
        ('minute-kaggle-search-cnstock', 'https://www.kaggle.com/api/v1/datasets/list',
         {'search': 'china stock 5min', 'page': 1}),
    ]
    with ThreadPoolExecutor(max_workers=3) as executor:
        futures = [executor.submit(fetch, *job) for job in jobs]
        for future in as_completed(futures):
            result, payload = future.result()
            if result['id'].startswith('minute-eastmoney'):
                bars = (payload.get('data') or {}).get('klines', []) if isinstance(payload, dict) else []
                result.update(rows=len(bars), first=bars[0] if bars else None, last=bars[-1] if bars else None)
            else:
                items = payload.get('items', []) if isinstance(payload, dict) else payload if isinstance(payload, list) else []
                result['candidates'] = [{key: item[key] for key in ['id', 'ref', 'full_name', 'html_url', 'description', 'lastUpdated'] if key in item}
                                        for item in items[:20] if isinstance(item, dict)]
            report['probes'].append(result)
            atomic(OUTPUT / 'minute.json', report)
            print(json.dumps({'phase': 'minute_source_probe', **result}, ensure_ascii=False), flush=True)
    report.update(status='source_validation_required', finishedAt=datetime.now(timezone.utc).isoformat(),
                  note='搜索命中、接口成功或单股样例均不代表完整历史成员三年分钟数据可用；未补零、未用日线替代。')
    atomic(OUTPUT / 'minute.json', report)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--kind', choices=['fundflow', 'minute'], required=True)
    args = parser.parse_args()
    {'fundflow': fundflow, 'minute': minute}[args.kind]()
