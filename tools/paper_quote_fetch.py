"""Read-only L1 quote collection for the paper market center."""
import argparse
import concurrent.futures
import json
import math
import re
import sys
import time
from datetime import datetime
from email.utils import parsedate_to_datetime

import requests
import paper_eastmoney_quote as eastmoney
from quote_schema import CHINA, parse_quote_batch, parse_sina, parse_tencent, quote_records, quote_symbol


MAX_CODES = 10_000
DEFAULT_BATCH_SIZE = 100
MAX_BATCH_SIZE = 200
MIN_REQUEST_INTERVAL = 0.2
QUOTE_CODE = re.compile(r'(?:(?:00|30|60)[0-9]{4}|(?:688|689|920)[0-9]{3})')
URLS = {'sina': 'https://hq.sinajs.cn/list=', 'tencent': 'https://qt.gtimg.cn/q=',
        'eastmoney': eastmoney.URL}
HEADERS = {'Referer': 'https://finance.sina.com.cn/', 'User-Agent': 'Mozilla/5.0'}
EASTMONEY_HEADERS = {'Referer': 'https://quote.eastmoney.com/', 'User-Agent': 'Mozilla/5.0'}
# Leave time for Python startup and serialization inside the router's 2-second
# deadline. An incomplete single-stock sweep still returns its verified rows.
EASTMONEY_SECONDS = 1.5


def optional_turnover(fields):
    try:
        value = float(fields[38])
        return value if math.isfinite(value) and value >= 0 else None
    except (IndexError, TypeError, ValueError):
        return None


def validate_codes(codes):
    if (not isinstance(codes, list) or not 1 <= len(codes) <= MAX_CODES
            or not all(isinstance(c, str) and QUOTE_CODE.fullmatch(c) for c in codes)
            or len(set(codes)) != len(codes)):
        raise ValueError('行情池需 1—10000 个不重复的六位代码，支持 00、30、60、688、689、920 开头的证券')


def validate_size(size):
    if type(size) is not int or not 1 <= size <= MAX_BATCH_SIZE:
        raise ValueError('HTTP 每批数量需为 1—200 的整数')


def parse_response(source, records, codes, received):
    parser = parse_sina if source == 'sina' else parse_tencent
    parsed = parse_quote_batch(parser, records, codes, received)
    if source == 'tencent':
        for row in parsed['data']:
            fields = records[quote_symbol(row['code'])].split('~')
            row['reported_limit_candidates'] = {
                'upper': fields[47] if len(fields) > 48 else None,
                'lower': fields[48] if len(fields) > 48 else None,
            }
            row['turnover_pct'] = optional_turnover(fields)
    return parsed


def elapsed(start):
    return round((time.monotonic() - start) * 1000, 2)


def retry_after_seconds(value, received):
    try:
        if value and value.strip().isdigit():
            return max(0, int(value.strip()))
        return max(0, math.ceil((parsedate_to_datetime(value) - received).total_seconds()))
    except (AttributeError, TypeError, ValueError, OverflowError):
        return 0


def fetch_provider(source, codes, batch_size=DEFAULT_BATCH_SIZE):
    validate_codes(codes)
    validate_size(batch_size)
    base_url = URLS[source]
    start = time.monotonic()
    data, failures, attempts = [], [], []
    result = {'provider': source, 'data': data, 'validation_failures': failures,
              'attempts': attempts, 'batchSize': batch_size}
    backup = source == 'eastmoney'
    if backup:
        batch_size = 1
    offset, next_request = 0, start
    with requests.Session() as session:
        session.trust_env = False
        while offset < len(codes):
            part = codes[offset:offset + batch_size]
            wait = next_request - time.monotonic()
            if backup and max(time.monotonic(), next_request) - start >= EASTMONEY_SECONDS - 0.15:
                failures.extend({'code': c, 'reason': '东方财富单股补位超出本轮时间预算'} for c in codes[offset:])
                break
            if wait > 0:
                time.sleep(wait)
            sent = time.monotonic()
            next_request = sent + MIN_REQUEST_INTERVAL
            attempt = {'offset': offset, 'count': len(part)}
            attempts.append(attempt)
            try:
                if backup:
                    timeout = max(0.05, (EASTMONEY_SECONDS - (sent - start)) / 2)
                    response = session.get(base_url, params=eastmoney.params(part[0]), headers=EASTMONEY_HEADERS,
                                           timeout=(timeout, timeout), allow_redirects=False)
                else:
                    symbols = [quote_symbol(code) for code in part]
                    response = session.get(base_url + ','.join(symbols), headers=HEADERS, timeout=(2, 4),
                                           allow_redirects=False)
                received = datetime.now(CHINA)
                status = getattr(response, 'status_code', 200)
                attempt.update(httpStatus=status, receivedAt=received.isoformat())
                # Only size errors can retry the same slice. Access or rate denials stop this source.
                if status in (413, 414, 431) and len(part) > 1:
                    batch_size = len(part) // 2
                    attempt['reducedTo'] = batch_size
                    continue
                if status != 200:
                    result['httpStatus'] = status
                    if status in (403, 429):
                        result['retryAfterSec'] = retry_after_seconds(getattr(response, 'headers', {}).get('Retry-After'), received)
                    raise requests.HTTPError(f'HTTP {status}')
                response.raise_for_status()
                if backup:
                    # A broken HTTP payload stops the source. A malformed row
                    # in a valid payload is isolated to its own stock code.
                    body = response.json()
                    try:
                        data.append(eastmoney.parse_eastmoney(body, part[0], received))
                        attempt.update(accepted=1, rejected=0)
                    except (ValueError, OverflowError) as error:
                        failures.append({'code': part[0], 'reason': str(error)[:160]})
                        attempt.update(accepted=0, rejected=1)
                    offset += 1
                    continue
                response.encoding = 'gb18030'
                records = quote_records(source, response.text)
                # Some endpoints return only a prefix of a long request with HTTP 200.
                # Preserve that prefix, then continue with the missing suffix at the observed size.
                present = [key in records for key in symbols]
                count = sum(present)
                if 50 <= count < len(part) and all(present[:count]):
                    batch_size = count
                    part = part[:count]
                    attempt['reducedTo'] = batch_size
                parsed = parse_response(source, records, part, received)
                data.extend(parsed['data'])
                failures.extend(parsed['validation_failures'])
                attempt.update(accepted=len(parsed['data']), rejected=len(parsed['validation_failures']))
                offset += len(part)
            except (requests.RequestException, OSError) as error:
                # A push2 connection closed without any HTTP response may mean
                # throttling. Cool just this provider, without inventing a status.
                if backup and isinstance(error, requests.ConnectionError) and 'RemoteDisconnected' in str(error):
                    result['retryAfterSec'] = 300
                reason = type(error).__name__ + ': ' + str(error)[:160]
                attempt['error'] = result['error'] = reason
                failures.extend({'code': c, 'reason': reason} for c in part)
                failures.extend({'code': c, 'reason': '来源请求已停止，未采集'} for c in codes[offset + len(part):])
                break
            finally:
                attempt['requestMs'] = elapsed(sent)
    result.update(receivedAt=datetime.now(CHINA).isoformat(), requestMs=elapsed(start),
                  effectiveBatchSize=batch_size)
    return result


def fetch_quotes(codes, *, batch_size=DEFAULT_BATCH_SIZE, sina_batch_size=None, tencent_batch_size=None, only_provider=None):
    validate_codes(codes)
    validate_size(batch_size)
    sizes = {'sina': sina_batch_size, 'tencent': tencent_batch_size}
    if only_provider is not None:
        if only_provider not in URLS:
            raise ValueError('未知报价来源')
        sizes = {only_provider: sizes.get(only_provider)}
    for size in sizes.values():
        if size is not None:
            validate_size(size)
    results = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        tasks = {}
        for source, size in sizes.items():
            size = batch_size if size is None else size
            options = {} if size == DEFAULT_BATCH_SIZE else {'batch_size': size}
            tasks[pool.submit(fetch_provider, source, codes, **options)] = source
        for task in concurrent.futures.as_completed(tasks):
            try:
                results.append(task.result())
            except Exception as error:
                results.append({'provider': tasks[task], 'error': type(error).__name__ + ': ' + str(error)[:200], 'data': []})
    return {'schema': 'paper.quote-batch.v1', 'receivedAt': datetime.now(CHINA).isoformat(), 'codes': codes,
            'providers': sorted(results, key=lambda x: x['provider']), 'brokerExecutionAllowed': False}


def main(argv=None):
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--codes')
    group.add_argument('--stdin', action='store_true', help='Read a JSON array of quote codes from stdin')
    parser.add_argument('--batch-size', type=int, default=DEFAULT_BATCH_SIZE)
    parser.add_argument('--sina-batch-size', type=int)
    parser.add_argument('--tencent-batch-size', type=int)
    parser.add_argument('--only-provider', choices=tuple(URLS))
    args = parser.parse_args(argv)
    try:
        codes = json.load(sys.stdin) if args.stdin else args.codes.split(',')
        batch = fetch_quotes(codes, batch_size=args.batch_size, sina_batch_size=args.sina_batch_size,
                             tencent_batch_size=args.tencent_batch_size, only_provider=args.only_provider)
        print(json.dumps(batch, ensure_ascii=True, allow_nan=False, separators=(',', ':')))
        return 0
    except Exception as error:
        print(json.dumps({'error': type(error).__name__ + ': ' + str(error)[:200]}))
        return 1


if __name__ == '__main__':
    sys.exit(main())
