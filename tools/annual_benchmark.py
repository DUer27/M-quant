"""复用项目公开指数适配器，核验沪深300价格指数；不插值、不访问禁用源。"""
import argparse
import importlib
import json
import math
import time
from datetime import date, datetime, timezone
from pathlib import Path

from prepare_long_backtest import ROOT, atomic, digest, read
from probe_backtest_sources import request_bytes, tencent_url, decode_rows


def normalize(rows, start, end):
    result = {}
    for row in rows:
        day = str(row['date'])[:10]
        date.fromisoformat(day)
        if not start <= day <= end:
            continue
        value = float(row['close'])
        if not math.isfinite(value) or value <= 0 or day in result:
            raise ValueError('基准日期重复或收盘价无效：' + day)
        result[day] = value
    return result


def verify(primary, secondary, calendar, start='2023-01-01', end='2025-12-31', tolerance=.011):
    if calendar != sorted(set(calendar)):
        raise ValueError('基准核验所用日历必须唯一且升序')
    sessions = [d for d in calendar if start <= d <= end]
    previous = [d for d in calendar if d < start]
    if not sessions or not previous:
        raise ValueError('缺少年度交易日历或起点前一交易日')
    base = previous[-1]
    expected = [base, *sessions]
    a, b = normalize(primary, base, end), normalize(secondary, base, end)
    missing_a = sorted(set(expected) - a.keys())
    missing_b = sorted(set(expected) - b.keys())
    extra = sorted((a.keys() | b.keys()) - set(expected))
    mismatch = [{'date': d, 'primary': a[d], 'secondary': b[d], 'difference': abs(a[d]-b[d])}
                for d in expected if d in a and d in b and abs(a[d]-b[d]) > tolerance]
    passed = not (missing_a or missing_b or extra or mismatch)
    return {'schema': 'annual-benchmark-verification.v1', 'status': 'passed' if passed else 'blocked',
            'verifiedAt': datetime.now(timezone.utc).isoformat(),
            'benchmarkId': '000300.XSHG', 'symbol': 'sh000300', 'returnType': 'price',
            'requestedRange': {'start': start, 'end': end}, 'baseDate': base,
            'expectedRows': len(expected), 'primaryRows': len(a), 'secondaryRows': len(b),
            'missingPrimary': missing_a, 'missingSecondary': missing_b, 'unexpectedDates': extra,
            'mismatchCount': len(mismatch), 'mismatches': mismatch[:30], 'absoluteTolerance': tolerance,
            'years': {str(y): sum(d.startswith(str(y)) for d in sessions)
                      for y in range(int(start[:4]), int(end[:4])+1)},
            'rows': [{'date': d, 'close': a[d]} for d in expected if d in a],
            'usesFutureData': False, 'imputedRows': 0}


def collect(root=ROOT, fetch=False):
    base = root / 'outputs/long-backtest/pipeline'
    folder = base / 'benchmark'
    calendar_path = root / 'outputs/live-market-data/history-backfill/calendar.json'
    calendar = read(calendar_path)['dates']
    sessions = [d for d in calendar if '2023-01-01' <= d <= '2025-12-31']
    base_day = max(d for d in calendar if d < '2023-01-01')
    primary, receipts, errors = [], [], []
    for year in range(int(base_day[:4]), 2026):
        path = folder / 'raw' / ('tencent-' + str(year) + '.json')
        value = read(path)
        if fetch and not value:
            try:
                url = tencent_url('sh000300', f'{year}-01-01', f'{year}-12-31', 'raw')
                body, status, _ = request_bytes(url, 18)
                payload = json.loads(body)
                node = (payload.get('data') or {}).get('sh000300', {})
                if 'day' not in node:
                    raise ValueError('指数原始day字段缺失，拒绝使用复权替代字段')
                rows = decode_rows('tencent', payload, 'sh000300', 'raw')
                if not rows:
                    raise ValueError('腾讯未返回指数日线')
                value = {'source': url, 'symbol': 'sh000300', 'returnType': 'price',
                         'retrievedAt': datetime.now(timezone.utc).isoformat(),
                         'httpStatus': status, 'payload': payload, 'rows': rows}
                atomic(path, value)
                time.sleep(1.2)
            except Exception as error:
                errors.append({'provider': 'tencent', 'year': year, 'error': str(error)[:300]})
                # 单次请求，不重试拒绝访问、限流或服务错误。
                break
        if value:
            if value.get('symbol') != 'sh000300' or value.get('returnType') != 'price':
                raise ValueError('腾讯缓存指数身份或收益口径无效')
            primary.extend(value['rows'])
            receipts.append({'file': str(path.relative_to(root)).replace('\\', '/'), 'sha256': digest(path), 'source': value['source']})
    secondary_path = folder / 'raw/sina.json'
    secondary_value = read(secondary_path)
    if fetch and not secondary_value:
        try:
            # 复用已安装 AKShare 的新浪指数解码器；网络请求复用项目有界读取函数。
            adapter = importlib.import_module('akshare.index.index_stock_zh')
            url = adapter.zh_sina_index_stock_hist_url.format('sh000300')
            body, status, _ = request_bytes(url, 18)
            content = body.decode('utf-8')
            decoder = adapter.py_mini_racer.MiniRacer()
            try:
                decoder.eval(adapter.hk_js_decode)
                records = decoder.call('d', content.split('=', 1)[1].split(';', 1)[0].replace('"', ''))
            finally:
                if hasattr(decoder, 'close'):
                    decoder.close()
            rows = [{'date': str(r['date'])[:10], 'close': r['close']} for r in records]
            secondary_value = {'source': url, 'symbol': 'sh000300', 'returnType': 'price',
                               'retrievedAt': datetime.now(timezone.utc).isoformat(),
                               'httpStatus': status, 'rawResponse': content, 'rows': rows}
            atomic(secondary_path, secondary_value)
        except Exception as error:
            errors.append({'provider': 'sina', 'error': str(error)[:300]})
    secondary = []
    if secondary_value:
        if secondary_value.get('symbol') != 'sh000300' or secondary_value.get('returnType') != 'price':
            raise ValueError('新浪缓存指数身份或收益口径无效')
        secondary = secondary_value['rows']
        receipts.append({'file': str(secondary_path.relative_to(root)).replace('\\', '/'),
                         'sha256': digest(secondary_path), 'source': secondary_value['source']})
    report = verify(primary, secondary, calendar)
    rows = report.pop('rows')
    report.update({'sources': receipts, 'errors': errors, 'calendarSha256': digest(calendar_path),
                   'calendarSource': read(calendar_path).get('source'),
                   'method': '腾讯原始day与新浪指数逐日核对；涵盖基准日、全部年度交易日，不补值'})
    if report['status'] == 'passed':
        target = folder / 'benchmark.jsonl'
        target.parent.mkdir(parents=True, exist_ok=True)
        temporary = target.with_suffix('.jsonl.tmp')
        temporary.write_text(''.join(json.dumps(r, allow_nan=False) + '\n' for r in rows), encoding='utf-8')
        temporary.replace(target)
        report['output'] = str(target.relative_to(root)).replace('\\', '/')
        report['sha256'] = digest(target)
    atomic(base / 'benchmark-verification.json', report)
    return report


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--project-root', type=Path, default=ROOT)
    p.add_argument('--fetch', action='store_true')
    args = p.parse_args()
    result = collect(args.project_root, args.fetch)
    print(json.dumps(result, ensure_ascii=True))
    raise SystemExit(0 if result['status'] == 'passed' else 2)
