"""Bounded, observation-only TDX requests. Never writes the main market cache."""
import argparse
import ipaddress
import json
import math
import re
import time
import uuid
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from market_data_refresh import ROOT, atomic_json, read_json, refresh_lock

CHINA = ZoneInfo('Asia/Shanghai')


def finite(value, positive=False):
    if isinstance(value, bool):
        raise ValueError('布尔值不是行情数值')
    result = float(value)
    if not math.isfinite(result) or result < 0 or positive and result == 0:
        raise ValueError('价格或数量无效')
    return result


def market(code):
    if not isinstance(code, str) or not re.fullmatch(r'(?:00|30|60)\d{4}', code):
        raise ValueError('仅支持已配置的沪深A股代码')
    return 1 if code.startswith('6') else 0


def validate_snapshot(snapshot):
    stocks = snapshot.get('stocks')
    if not isinstance(stocks, list) or not 1 <= len(stocks) <= 3 or len({s['code'] for s in stocks}) != len(stocks):
        raise ValueError('TDX试验股票限定1—3只且不得重复')
    for stock in stocks:
        market(stock['code'])
        if not isinstance(stock.get('name'), str) or not stock['name'].strip():
            raise ValueError('股票名称缺失')
    endpoints = snapshot.get('endpoints', [])
    if not 1 <= len(endpoints) <= 3:
        raise ValueError('每轮最多3个固定行情站点')
    for endpoint in endpoints:
        ipaddress.IPv4Address(endpoint['host'])
        if endpoint['port'] not in (7709, 7719, 80):
            raise ValueError('行情端口无效')
    for key, low, high in [('socket_timeout_seconds', .2, 5), ('deadline_seconds', 1, 30), ('minute_count', 1, 240)]:
        value = snapshot.get(key)
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not low <= value <= high:
            raise ValueError('请求预算无效：' + key)
    if not isinstance(snapshot['minute_count'], int):
        raise ValueError('分钟数量必须是整数')
    return snapshot


def normalize_quote(raw, stock, received_at, endpoint):
    if raw.get('code') != stock['code'] or raw.get('market') != market(stock['code']):
        raise ValueError('报价市场或代码不匹配')
    prices = {dest: finite(raw[key], True) for dest, key in [('last', 'price'), ('previous_close', 'last_close'), ('open', 'open'), ('high', 'high'), ('low', 'low')]}
    if prices['high'] < max(prices[k] for k in ['open', 'last', 'low']) or prices['low'] > min(prices[k] for k in ['open', 'last', 'high']):
        raise ValueError('报价OHLC关系无效')
    book = {}
    for dest, prefix in [('bids', 'bid'), ('asks', 'ask')]:
        book[dest] = [{'price': finite(raw[f'{prefix}{i}']), 'volume_raw': finite(raw[f'{prefix}_vol{i}'])} for i in range(1, 6)]
    if book['bids'][0]['price'] and book['asks'][0]['price'] and book['bids'][0]['price'] > book['asks'][0]['price']:
        raise ValueError('买一高于卖一')
    return {'code': stock['code'], 'name': stock['name'], 'market': market(stock['code']), 'source': 'tdx.quote',
            **prices, **book, 'volume_raw': finite(raw['vol']), 'amount_raw': finite(raw['amount']),
            'source_clock_raw': raw.get('servertime'), 'source_time': None, 'received_at': received_at,
            'time_quality': 'unverified_clock_only', 'units_verified': False, 'quantity_unit': 'native_unverified',
            'endpoint': endpoint, 'strategy_eligible': False, 'adjust': 'none'}


def normalize_minutes(raw, stock, received_at, endpoint):
    if not raw:
        raise ValueError('分钟接口返回空数据')
    now = datetime.fromisoformat(received_at)
    rows = {}
    reordered = False
    previous = None
    for item in raw:
        stamp = datetime.strptime(item['datetime'], '%Y-%m-%d %H:%M').replace(tzinfo=CHINA)
        if stamp > now:
            raise ValueError('分钟标签超过本机接收时间，保留原始响应待核实')
        clock = stamp.strftime('%H:%M')
        if not ('09:30' <= clock <= '11:30' or '13:00' <= clock <= '15:00'):
            raise ValueError('分钟标签不在支持的交易时段')
        row = {k: finite(item[k], True) for k in ['open', 'high', 'low', 'close']}
        if row['high'] < max(row.values()) or row['low'] > min(row.values()):
            raise ValueError('分钟OHLC关系无效')
        row.update(time=stamp.isoformat(), volume_raw=finite(item['vol']), amount_raw=finite(item['amount']), closure_verified=False)
        if row['time'] in rows and rows[row['time']] != row:
            raise ValueError('同标签分钟数据冲突')
        reordered |= previous is not None and stamp < previous
        previous = stamp
        rows[row['time']] = row
    ordered = [rows[key] for key in sorted(rows)]
    date = ordered[-1]['time'][:10]
    selected = [row for row in ordered if row['time'][:10] == date]
    return {'code': stock['code'], 'name': stock['name'], 'source': 'tdx.minute', 'endpoint': endpoint,
            'as_of': date, 'source_time': selected[-1]['time'], 'received_at': received_at, 'rows': selected,
            'count': len(selected), 'returned_count': len(raw), 'reordered': reordered, 'adjust': 'none',
            'units_verified': False, 'quantity_unit': 'native_unverified', 'closure_verified': False, 'strategy_eligible': False}


class TdxClient:
    """Keep small binary response evidence without editing the installed package."""
    def __init__(self, evidence):
        from pytdx.hq import TdxHq_API
        self.api = TdxHq_API(raise_exception=True, auto_retry=False, heartbeat=False)
        self.evidence = evidence

    def connect(self, host, port, timeout):
        if not self.api.connect(host, port, time_out=timeout):
            raise ConnectionError('行情站点未完成握手')

    def request(self, kind, *args):
        from pytdx.parser.get_security_quotes import GetSecurityQuotesCmd
        from pytdx.parser.get_security_bars import GetSecurityBarsCmd
        parent = GetSecurityQuotesCmd if kind == 'quote' else GetSecurityBarsCmd
        evidence = self.evidence

        class RecordingParser(parent):
            def parseResponse(self, body):
                evidence.append({'kind': kind, 'body_length': len(body), 'body_prefix_hex': bytes(body[:48]).hex()})
                return super().parseResponse(body)

        parser = RecordingParser(self.api.client, lock=self.api.lock)
        parser.setParams(*args)
        return parser.call_api()

    def quotes(self, stocks):
        return self.request('quote', [(market(s['code']), s['code']) for s in stocks])

    def minutes(self, code, count):
        return self.request('minute', 8, market(code), code, 0, count)

    def disconnect(self):
        self.api.disconnect()


def failure(error):
    cause = getattr(error, 'original_exception', None) or error
    return {'error_type': type(cause).__name__, 'reason': str(cause)[:200]}


def collect(snapshot, runtime, client_factory=TdxClient, clock=lambda: datetime.now(CHINA), timer=time.monotonic):
    validate_snapshot(snapshot)
    runtime = Path(runtime)
    with refresh_lock(runtime):
        started = timer()
        report = {'schema': 'tdx-observation.v1', 'run_id': uuid.uuid4().hex, 'request_id': snapshot.get('request_id'), 'started_at': clock().isoformat(),
                  'state': 'running', 'source_revision': snapshot['source_revision'], 'pool_version': snapshot['pool_version'],
                  'stocks': snapshot['stocks'], 'quotes': [], 'minutes': [], 'attempts': [], 'strategy_eligible': False,
                  'units_verified': False, 'automatic_enabled': False}
        run_path = runtime / 'runs' / (report['run_id'] + '.json')
        quotes, minutes = {}, {}
        def persist():
            report['quotes'] = list(quotes.values()); report['minutes'] = list(minutes.values())
            report['coverage'] = {'quotes': len(quotes), 'minutes': len(minutes), 'total': len(snapshot['stocks'])}
            atomic_json(run_path, report); atomic_json(runtime / 'latest.json', report)
        persist()
        for endpoint in snapshot['endpoints']:
            if timer() - started >= snapshot['deadline_seconds']:
                break
            attempt = {**endpoint, 'started_at': clock().isoformat(), 'checks': [], 'payloads': [], 'handshake': False}
            report['attempts'].append(attempt)
            client = None
            try:
                client = client_factory(attempt['payloads'])
                client.connect(endpoint['host'], endpoint['port'], snapshot['socket_timeout_seconds'])
                attempt['handshake'] = True
                requests = [('quote', None)] if len(quotes) < len(snapshot['stocks']) else []
                requests += [('minute', stock) for stock in snapshot['stocks'] if stock['code'] not in minutes]
                for kind, stock in requests:
                    if timer() - started >= snapshot['deadline_seconds']:
                        break
                    check = {'kind': kind, 'code': stock['code'] if stock else None, 'started_at': clock().isoformat()}
                    tick = timer()
                    try:
                        raw = client.quotes(snapshot['stocks']) if kind == 'quote' else client.minutes(stock['code'], snapshot['minute_count'])
                        check['raw'] = raw
                        check['received_at'] = clock().isoformat()
                        if kind == 'quote':
                            if not raw:
                                raise ValueError('报价接口返回空数据；握手成功不代表行情可用')
                            keys = [(row.get('market'), row.get('code')) for row in raw]
                            if len(set(keys)) != len(keys):
                                raise ValueError('报价响应含重复市场/代码')
                            by_key = dict(zip(keys, raw)); check['symbol_errors'] = []
                            for selected in snapshot['stocks']:
                                code = selected['code']
                                try:
                                    quote = normalize_quote(by_key[(market(code), code)], selected, check['received_at'], endpoint)
                                    quotes.setdefault(code, quote)
                                except (KeyError, TypeError, ValueError) as error:
                                    check['symbol_errors'].append({'code': code, **failure(error)})
                            check['ok'] = not check['symbol_errors']
                        else:
                            series = normalize_minutes(raw, stock, check['received_at'], endpoint)
                            minutes[stock['code']] = series; check['ok'] = True
                    except Exception as error:
                        check.update(ok=False, **failure(error))
                    check['elapsed_seconds'] = round(timer() - tick, 3)
                    attempt['checks'].append(check); persist()
            except Exception as error:
                attempt.update(failure(error))
            finally:
                if client:
                    try:
                        client.disconnect()
                    except Exception as error:
                        attempt['disconnect_warning'] = failure(error)
                persist()
            if len(quotes) == len(minutes) == len(snapshot['stocks']):
                break
        report['state'] = 'sample_available' if len(quotes) == len(minutes) == len(snapshot['stocks']) else 'partial' if quotes or minutes else 'failed'
        report['finished_at'] = clock().isoformat(); report['elapsed_seconds'] = round(timer() - started, 3)
        report['note'] = '独立通达信观察样本；报价源日期、量额单位和分钟闭合均待核实。' if quotes or minutes else '站点已尝试，但未取得有效报价或分钟K线；请查看空响应、协议解析和网络失败记录。'
        persist()
        if quotes or minutes:
            atomic_json(runtime / 'last-sample.json', report)
        return report


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--snapshot', required=True); parser.add_argument('--runtime', default=str(ROOT / 'outputs/live-market-data/tdx-trial'))
    args = parser.parse_args()
    result = collect(read_json(args.snapshot), Path(args.runtime))
    print(json.dumps({key: result[key] for key in ['run_id', 'state', 'coverage', 'elapsed_seconds']}, ensure_ascii=False))


if __name__ == '__main__':
    main()
