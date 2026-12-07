"""Download real 2009+ daily bars into separate archives; never fill missing bars."""
from __future__ import annotations

import argparse
import csv
import hashlib
import importlib
import json
import math
import os
import re
import sys
import shutil
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED
from datetime import datetime, timedelta, timezone, date
from pathlib import Path

CHINA = timezone(timedelta(hours=8))
FIELDS = ['date', 'code', 'open', 'high', 'low', 'close', 'volume', 'amount', 'source', 'adjust', 'name', 'security', 'volume_unit']
NON_EQUITIES = {
    '810011': {'name': '优机定转', 'type': 'convertible_bond', 'source': 'https://static.cninfo.com.cn/finalpage/2026-06-08/1225358340.PDF'},
    '810013': {'name': '万通定转', 'type': 'convertible_bond', 'source': 'https://www.bse.cn/disclosure/2026/2026-04-15/4ada2ad06a8747f5a750fc4ec7effc13.pdf'},
    '810014': {'name': '莱特定转', 'type': 'convertible_bond', 'source': 'https://static.cninfo.com.cn/finalpage/2026-08-10/1225467343.PDF'},
}


def timestamp():
    return datetime.now(CHINA).isoformat()


def load(path, fallback=None):
    try:
        return json.loads(Path(path).read_text(encoding='utf-8-sig'))
    except (OSError, ValueError):
        return fallback


def atomic(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + '\n', encoding='utf-8')
    for attempt in range(8):
        try:
            temporary.replace(path)
            return
        except PermissionError:
            if attempt == 7:
                raise
            time.sleep(.03 * (attempt + 1))


def iso_date(value):
    try:
        text = str(value)[:10]
        return date.fromisoformat(text).isoformat()
    except (ValueError, TypeError):
        return None


def market(code):
    if code.startswith('6'):
        return 'sh'
    if code.startswith(('0', '3')):
        return 'sz'
    if code.startswith(('4', '8', '92')):
        return 'bj'
    return None


def in_target_lifecycle(stock, end):
    return stock['code'] not in NON_EQUITIES and (not stock.get('delisted_date') or stock['delisted_date'] >= '2009-01-01') and (not stock.get('listed_date') or stock['listed_date'] <= end)


def nontrading_evidence(path, stock, end, dates):
    evidence = load(path, {})
    symbol = stock['exchange'] + '.' + stock['code']
    if evidence.get('source') != 'baostock.history.raw' or evidence.get('code') != symbol or evidence.get('error_code') != '0':
        return None
    minimum = max('2009-01-01', stock.get('listed_date') or '2009-01-01')
    maximum = min(end, stock.get('delisted_date') or end)
    expected = {day for day in dates if minimum <= day <= maximum}
    rows = evidence.get('rows', [])
    if not expected or len(rows) != len(expected) or {row.get('date') for row in rows} != expected:
        return None
    if any(row.get('tradestatus') != '0' or row.get('code') != symbol for row in rows):
        return None
    return {'status_records': len(rows), 'first_date': min(expected), 'last_date': max(expected),
            'sha256': hashlib.sha256(Path(path).read_bytes()).hexdigest(),
            'note': '来源逐日tradestatus=0且覆盖目标上市区间全部日历交易日；仅保存状态证据，来源平移报价未写成真实成交K线。'}


def normalized_bar(raw, stock, day, source, volume_unit):
    if day is None:
        raise ValueError('来源含无效日期')
    values = {}
    for key in ['open', 'high', 'low', 'close', 'volume']:
        value = raw.get(key)
        if value is None or value == '':
            raise ValueError(f'{day}缺少{key}')
        value = float(value)
        if not math.isfinite(value):
            raise ValueError(f'{day}的{key}不是有限数值')
        values[key] = value
    if min(values[k] for k in ['open', 'high', 'low', 'close']) <= 0 or values['volume'] < 0:
        raise ValueError(f'{day}含非正原始价格或负成交量')
    if values['high'] < max(values['open'], values['low'], values['close']) - 1e-8 or values['low'] > min(values['open'], values['high'], values['close']) + 1e-8:
        raise ValueError(f'{day}的OHLC关系异常')
    amount = raw.get('amount')
    if amount is not None and amount != '':
        amount = float(amount)
        if not math.isfinite(amount) or amount < 0:
            raise ValueError(f'{day}成交额异常')
    else:
        amount = ''
    return {'date': day, 'code': stock['code'], **values, 'amount': amount,
            'source': source, 'adjust': 'none', 'name': stock['name'],
            'security': stock['code'] + '.' + stock['exchange'].upper(), 'volume_unit': volume_unit}


def normalize_rows(rows, stock, start, end, source, volume_unit, quarantine=None):
    """Use original returned dates and values; optional invalid-bar quarantine never repairs bars."""
    result, seen = [], {}
    for raw in rows:
        day = iso_date(raw.get('date'))
        if day is not None and not start <= day <= end:
            continue
        try:
            row = normalized_bar(raw, stock, day, source, volume_unit)
        except (ValueError, TypeError) as error:
            if quarantine is None:
                raise
            quarantine.append({'raw': raw, 'reason': str(error)})
            continue
        if day in seen:
            if row != seen[day]:
                raise ValueError(f'{day}同日来源记录冲突')
            continue
        seen[day] = row
        result.append(row)
    result.sort(key=lambda row: row['date'])
    if not result:
        raise ValueError('来源未返回目标区间内真实行情')
    return result


class Paused(Exception):
    pass


class Downloader:
    def __init__(self, root, workers=3, interval=.18, limit=None, review_edges=False):
        self.root = Path(root).resolve()
        base = Path(os.environ.get('M_QUANT_MARKET_DATA_DIR') or self.root / 'outputs/live-market-data')
        self.runtime = base / 'history-backfill'
        self.archive = base / 'history-archive'
        self.runtime.mkdir(parents=True, exist_ok=True)
        self.workers, self.interval, self.limit = workers, interval, limit
        self.review_edges = review_edges
        self.state_path = self.runtime / 'status.json'
        self.control_path = self.runtime / 'control.json'
        self.lock_path = self.runtime / 'worker-lock.json'
        self.lock = threading.RLock()
        self.request_lock = threading.Lock()
        self.local = threading.local()
        self.contexts = []
        self.next_request = 0.0
        self.stop = threading.Event()
        self.active = {}
        self.state = {'schema': 'history-backfill.v1', 'run_id': uuid.uuid4().hex,
                      'state': 'preparing', 'pid': os.getpid(), 'started_at': timestamp(),
                      'requested_start': '2009-01-01', 'requested_end': '2026-12-31',
                      'total': 0, 'processed': 0, 'downloaded': 0, 'failed': 0, 'reused': 0,
                      'rows': 0, 'years': {}, 'nontrading': 0, 'supplement_rows': 0, 'quarantined_rows': 0, 'boundary_pending': 0, 'recent_failures': [], 'source_notes': [],
                      'backtest_eligible': False, 'message': '正在核验交易日历与证券主表'}

    def save(self, **updates):
        with self.lock:
            self.state.update(updates)
            self.state.update(heartbeat_at=timestamp(), active=list(self.active.values()))
            atomic(self.state_path, self.state)

    def paused(self):
        return self.stop.is_set() or load(self.control_path, {}).get('pause', False)

    def check_pause(self):
        if self.paused():
            raise Paused('收到暂停请求；已完成文件保留，可断点继续')

    def session(self):
        if not hasattr(self.local, 'session'):
            import requests
            session = requests.Session()
            session.headers.update({'User-Agent': 'Mozilla/5.0 M-quant history research', 'Referer': 'https://finance.sina.com.cn/'})
            self.local.session = session
        return self.local.session

    def get(self, url, **kwargs):
        self.check_pause()
        with self.request_lock:
            delay = self.next_request - time.monotonic()
            if delay > 0:
                time.sleep(delay)
            self.next_request = time.monotonic() + self.interval
        response = self.session().get(url, timeout=(5, 12), **kwargs)
        if response.status_code in (403, 429):
            self.stop.set()
            self.save(state='pausing', message=f'来源返回HTTP{response.status_code}，停止新增请求，保留进度等待处理')
            raise Paused('来源限流或拒绝访问，未绕过限制')
        response.raise_for_status()
        if len(response.content) > 2_000_000:
            raise ValueError('来源单次响应超过2MB，停止解析该证券')
        return response

    def source_tables(self):
        import akshare as ak
        import requests
        # Bound calls made by the installed SDK; retain the user's current proxy configuration.
        original = requests.sessions.Session.request
        def bounded(session, *args, **kwargs):
            kwargs.setdefault('timeout', (5, 12))
            return original(session, *args, **kwargs)
        requests.sessions.Session.request = bounded
        calendar = ak.tool_trade_date_hist_sina()
        dates = sorted({iso_date(day) for day in calendar['trade_date']} - {None})
        today = datetime.now(CHINA)
        if not dates or dates[-1] < today.date().isoformat():
            raise ValueError('来源交易日历不足，不能确认补采截止日')
        eligible = [day for day in dates if day < today.date().isoformat() or day == today.date().isoformat() and today.strftime('%H:%M') >= '16:30']
        end = min(getattr(self, 'end_limit', '2026-12-31'), eligible[-1])
        atomic(self.runtime / 'calendar.json', {'source': 'sina.trade_calendar.via_akshare', 'retrieved_at': timestamp(), 'dates': dates})
        self.dates = dates
        self.end = end
        stocks = {}
        old_pool = self.root / 'outputs/sources/akshare/processed/a_share_eastmoney_all_a_20260720.csv'
        if old_pool.exists():
            with old_pool.open(encoding='utf-8-sig', newline='') as stream:
                for row in csv.DictReader(stream):
                    code = str(row['code']).zfill(6)
                    if re.fullmatch(r'\d{6}', code) and market(code):
                        stocks[code] = {'code': code, 'name': row.get('name') or code, 'exchange': market(code), 'listed_date': None, 'delisted_date': None, 'status': 'legacy_pool', 'metadata_source': 'existing_pool_20260720'}
        library = load(self.root / 'platform/quant-factor-platform/config/stock-library.json', {})
        priority = {row['code'] for row in library.get('stocks', []) if row.get('daily')}
        for row in library.get('stocks', []):
            code = row['code']
            if market(code):
                stocks.setdefault(code, {'code': code, 'name': row['name'], 'exchange': market(code), 'listed_date': None, 'delisted_date': None, 'status': 'managed_pool', 'metadata_source': 'stock_library'})
        jobs = [
            ('sse_main', lambda: ak.stock_info_sh_name_code(symbol='主板A股'), '证券代码', '证券简称', '上市日期', None, 'sh', 'listed'),
            ('sse_star', lambda: ak.stock_info_sh_name_code(symbol='科创板'), '证券代码', '证券简称', '上市日期', None, 'sh', 'listed'),
            ('szse', lambda: ak.stock_info_sz_name_code(symbol='A股列表'), 'A股代码', 'A股简称', 'A股上市日期', None, 'sz', 'listed'),
            ('bse', lambda: ak.stock_info_bj_name_code(), '证券代码', '证券简称', '上市日期', None, 'bj', 'listed'),
            # Installed AKShare maps SSE's DELIST_DATE to this misleading display name.
            ('sse_delisted', lambda: ak.stock_info_sh_delist(), '公司代码', '公司简称', '上市日期', '暂停上市日期', 'sh', 'delisted'),
            ('szse_delisted', lambda: ak.stock_info_sz_delist(), '证券代码', '证券简称', '上市日期', '终止上市日期', 'sz', 'delisted'),
        ]
        notes = []
        for key, fn, code_key, name_key, listed_key, delisted_key, exchange, status in jobs:
            self.check_pause()
            try:
                frame = fn()
                if code_key not in frame:
                    raise ValueError('证券主表字段不匹配')
                atomic(self.runtime / 'sources' / (key + '.json'), {'source': key, 'retrieved_at': timestamp(), 'columns': list(frame.columns), 'field_semantics': {'暂停上市日期': 'SSE DELIST_DATE via installed AKShare column mapping'} if key == 'sse_delisted' else {}, 'rows': json.loads(frame.to_json(orient='records', date_format='iso', force_ascii=False))})
                count = 0
                for _, row in frame.iterrows():
                    code = str(row[code_key]).split('.')[0].zfill(6)
                    if not re.fullmatch(r'\d{6}', code) or market(code) != exchange:
                        continue
                    previous = stocks.get(code, {})
                    listed_date = iso_date(row.get(listed_key))
                    delisted_date = iso_date(row.get(delisted_key)) if delisted_key else None
                    stocks[code] = {**previous, 'code': code, 'name': str(row.get(name_key) or previous.get('name') or code), 'exchange': exchange, 'listed_date': listed_date or previous.get('listed_date'), 'delisted_date': delisted_date or previous.get('delisted_date'), 'status': status, 'metadata_source': key}
                    count += 1
                notes.append({'source': key, 'state': 'received', 'rows': count})
            except Exception as error:
                notes.append({'source': key, 'state': 'unavailable', 'reason': str(error)[:250]})
            self.save(source_notes=notes)
        selected = [stock for stock in stocks.values() if in_target_lifecycle(stock, end)]
        excluded = [{**stock, 'exclusion': NON_EQUITIES.get(stock['code'], {'reason': '上市区间不与管理目标相交'})} for stock in stocks.values() if not in_target_lifecycle(stock, end)]
        selected.sort(key=lambda stock: (stock['code'] not in priority, stock.get('listed_date') or '9999', stock['code']))
        if self.limit:
            selected = selected[:self.limit]
        atomic(self.runtime / 'universe.json', {'schema': 'historical-security-universe.v1', 'retrieved_at': timestamp(), 'target_start': '2009-01-01', 'target_end': end, 'sources': notes, 'stocks': selected, 'excluded_stocks': excluded, 'note': '当前与退市主表合并，不等于已具备逐日ST/停牌或历史指数成分；未确认字段保持为空。'})
        self.save(actual_end=end, total=len(selected), source_notes=notes, state='running', message='正在补采2009年以来日线原始价格；上市前不补造记录')
        return selected

    def sina(self, stock):
        import akshare as ak
        # Follow AKShare's installed module layout while retaining raw decoding.
        module = importlib.import_module(ak.stock_zh_a_daily.__module__)
        if not hasattr(self.local, 'decoder'):
            context = module.py_mini_racer.MiniRacer()
            context.eval(module.hk_js_decode)
            self.local.decoder = context
            with self.lock:
                self.contexts.append(context)
        response = self.get(module.zh_sina_a_stock_hist_url.format(stock['exchange'] + stock['code']))
        text = response.text
        raw_path = self.archive / 'raw/sina' / (stock['code'] + '.txt')
        raw_path.parent.mkdir(parents=True, exist_ok=True)
        raw_path.write_bytes(response.content)
        if '=' not in text:
            raise ValueError('新浪未返回可解析历史数据')
        encoded = text.split('=', 1)[1].split(';', 1)[0].strip().strip('"')
        raw_rows = self.local.decoder.call('d', encoded)
        if not isinstance(raw_rows, list):
            raise ValueError('新浪历史返回为空或格式不受支持')
        if len(raw_rows) > 20000:
            raise ValueError('来源历史行数超过单证券检查上限')
        # Do not use stock_zh_a_daily: its shares merge may forward-fill OHLC dates.
        quarantined = []
        rows = normalize_rows(raw_rows, stock, max('2009-01-01', stock.get('listed_date') or '2009-01-01'), min(self.end, stock.get('delisted_date') or self.end), 'sina.history.raw', 'shares', quarantine=quarantined)
        self.local.quarantined = quarantined
        return rows, 'sina-none'

    def tencent(self, stock, start=None, end=None):
        if stock['exchange'] == 'bj':
            raise ValueError('腾讯适配器未核验北交所历史，不能套用沪深代码')
        rows = []
        start = max(start or '2009-01-01', '2009-01-01', stock.get('listed_date') or '2009-01-01')
        end = min(end or self.end, self.end, stock.get('delisted_date') or self.end)
        if start > end:
            raise ValueError('证券已确认的上市区间不与目标范围相交')
        first_year, last_year = int(start[:4]), int(end[:4])
        for first in range(first_year, last_year + 1, 5):
            self.check_pause()
            a, b = max(start, f'{first}-01-01'), min(end, f'{min(first + 4, last_year)}-12-31')
            symbol = stock['exchange'] + stock['code']
            response = self.get('https://web.ifzq.gtimg.cn/appstock/app/fqkline/get', params={'param': f'{symbol},day,{a},{b},2000,'})
            value = response.json()
            if value.get('code') != 0:
                raise ValueError('腾讯返回非零状态')
            source_rows = (value.get('data') or {}).get(symbol, {}).get('day', [])
            if len(source_rows) >= 2000:
                raise ValueError('腾讯触及返回条数上限，未将截断窗口计为完整')
            raw_path = self.archive / 'raw/tencent' / stock['code'] / (a + '_' + b + '.json')
            raw_path.parent.mkdir(parents=True, exist_ok=True)
            raw_path.write_bytes(response.content)
            for values in source_rows:
                if len(values) < 6:
                    raise ValueError('腾讯缺少OHLCV')
                row = dict(zip(['date', 'open', 'close', 'high', 'low', 'volume'], values[:6]))
                if not a <= str(row['date']) <= b:
                    raise ValueError('腾讯未遵守请求的历史窗口')
                rows.append(row)
        return normalize_rows(rows, stock, start, end, 'tencent.history.raw', 'hands'), 'tencent-none'

    def review_receipt(self, receipt, stock):
        """Try genuine alternate-source edge bars; absence remains unresolved, never filled."""
        if not self.review_edges:
            return receipt
        supplements = receipt.get('supplements', [])
        verified = all((self.archive / item['relative_file']).is_file() and hashlib.sha256((self.archive / item['relative_file']).read_bytes()).hexdigest() == item['sha256'] for item in supplements)
        if receipt.get('edge_review') and verified:
            return receipt
        minimum = max('2009-01-01', stock.get('listed_date') or '2009-01-01')
        maximum = min(self.end, stock.get('delisted_date') or self.end)
        expected = [day for day in self.dates if minimum <= day <= maximum]
        if not expected:
            return receipt
        first, last = receipt['first_date'], receipt['last_date']
        windows = []
        if first > expected[0]:
            windows.append((expected[0], (date.fromisoformat(first) - timedelta(days=1)).isoformat()))
        if last < expected[-1]:
            windows.append(((date.fromisoformat(last) + timedelta(days=1)).isoformat(), expected[-1]))
        rows, errors = [], []
        if windows and receipt['source'] == 'sina.history.raw' and stock['exchange'] != 'bj':
            for a, b in windows:
                try:
                    found, _ = self.tencent(stock, a, b)
                    rows.extend(found)
                except Paused:
                    raise
                except Exception as error:
                    errors.append({'source': 'tencent', 'start': a, 'end': b, 'reason': str(error)[:250]})
        if rows:
            relative = Path('daily/tencent-none') / (stock['code'] + '.csv')
            target = self.archive / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            temporary = target.with_name(target.name + '.' + uuid.uuid4().hex + '.tmp')
            rows.sort(key=lambda row: row['date'])
            with temporary.open('w', newline='', encoding='utf-8') as stream:
                writer = csv.DictWriter(stream, fieldnames=FIELDS); writer.writeheader(); writer.writerows(rows)
            temporary.replace(target)
            years = {}
            for row in rows:
                years[row['date'][:4]] = years.get(row['date'][:4], 0) + 1
            supplements = [{'relative_file': relative.as_posix(), 'sha256': hashlib.sha256(target.read_bytes()).hexdigest(), 'rows': len(rows), 'years': years, 'first_date': rows[0]['date'], 'last_date': rows[-1]['date'], 'source': 'tencent.history.raw', 'volume_unit': 'hands'}]
            first, last = min(first, rows[0]['date']), max(last, rows[-1]['date'])
        receipt = {**receipt, 'supplements': supplements, 'coverage_first_date': first, 'coverage_last_date': last,
                   'coverage_start_matches': first == expected[0], 'coverage_end_matches': last == expected[-1],
                   'edge_review': {'reviewed_at': timestamp(), 'windows': windows, 'errors': errors,
                                   'note': '边界未匹配仍需核验历史停牌或来源缺失；未将无返回解释为停牌。'}}
        atomic(self.runtime / 'receipts' / (stock['code'] + '.json'), receipt)
        return receipt

    def one(self, stock):
        code = stock['code']
        path = self.runtime / 'receipts' / (code + '.json')
        evidence_file = self.archive / 'status/baostock' / (code + '.json')
        evidence = nontrading_evidence(evidence_file, stock, self.end, self.dates)
        if evidence:
            receipt = {'state': 'nontrading', 'code': code, 'name': stock['name'], 'metadata': stock,
                       'source': 'baostock.tradestatus', 'relative_file': f'status/baostock/{code}.json',
                       'actual_end': self.end, 'rows': 0, 'years': {}, **evidence, 'backtest_eligible': False, 'retrieved_at': timestamp()}
            atomic(path, receipt)
            return receipt
        previous = load(path, {})
        same_lifecycle = all(previous.get('metadata', {}).get(key) == stock.get(key) for key in ['listed_date', 'delisted_date'])
        if previous.get('state') == 'downloaded' and previous.get('actual_end') == self.end and same_lifecycle:
            file = self.archive / previous.get('relative_file', 'missing')
            if file.is_file() and hashlib.sha256(file.read_bytes()).hexdigest() == previous.get('sha256'):
                return {**self.review_receipt(previous, stock), 'reused': True}
        with self.lock:
            self.active[code] = {'code': code, 'name': stock['name']}
        errors = []
        try:
            self.check_pause()
            for provider in [self.sina, self.tencent]:
                try:
                    self.local.quarantined = []
                    rows, archive_key = provider(stock)
                    quarantined = self.local.quarantined
                    if quarantined:
                        atomic(self.runtime / 'quarantine' / (code + '.json'), {'code': code, 'source': rows[0]['source'], 'retrieved_at': timestamp(), 'rows': quarantined, 'note': '原样隔离异常行，未填补或修复价格，不计为可交易行情。'})
                    relative = Path('daily') / archive_key / (code + '.csv')
                    target = self.archive / relative
                    target.parent.mkdir(parents=True, exist_ok=True)
                    temporary = target.with_name(target.name + '.' + uuid.uuid4().hex + '.tmp')
                    with temporary.open('w', newline='', encoding='utf-8') as stream:
                        writer = csv.DictWriter(stream, fieldnames=FIELDS)
                        writer.writeheader()
                        writer.writerows(rows)
                    temporary.replace(target)
                    years = {}
                    for row in rows:
                        years[row['date'][:4]] = years.get(row['date'][:4], 0) + 1
                    minimum = max('2009-01-01', stock.get('listed_date') or '2009-01-01')
                    expected_first = next((day for day in self.dates if minimum <= day <= self.end), None)
                    receipt = {'state': 'downloaded', 'code': code, 'name': stock['name'], 'metadata': stock,
                               'rows': len(rows), 'first_date': rows[0]['date'], 'last_date': rows[-1]['date'],
                               'source': rows[0]['source'], 'adjust': 'none', 'volume_unit': rows[0]['volume_unit'],
                               'requested_start': '2009-01-01', 'actual_end': self.end,
                               'listed_date_verified': bool(stock.get('listed_date')), 'expected_first': expected_first,
                               'start_matches': rows[0]['date'] == expected_first if expected_first else None,
                               'end_matches': rows[-1]['date'] == self.end if stock['status'] == 'listed' else None,
                               'coverage_note': '只记录真实返回。起止差异与交易日缺口需结合历史停牌、退市和公司行动核验，下载成功不等于正式回测准入。',
                               'years': years, 'quarantined_rows': len(quarantined), 'relative_file': relative.as_posix(), 'sha256': hashlib.sha256(target.read_bytes()).hexdigest(),
                               'retrieved_at': timestamp(), 'previous_source_errors': errors, 'backtest_eligible': False}
                    atomic(path, receipt)
                    return self.review_receipt(receipt, stock)
                except Paused:
                    raise
                except Exception as error:
                    errors.append({'source': provider.__name__, 'reason': str(error)[:300]})
            receipt = {'state': 'failed', 'code': code, 'name': stock['name'], 'actual_end': self.end, 'retrieved_at': timestamp(), 'errors': errors, 'backtest_eligible': False}
            atomic(path, receipt)
            return receipt
        finally:
            with self.lock:
                self.active.pop(code, None)

    def heartbeat(self):
        while not self.stop.wait(3):
            self.save()

    def run(self):
        from market_data_refresh import refresh_lock
        try:
            with refresh_lock(self.archive):
                return self.run_unlocked()
        except RuntimeError:
            self.save(state='paused', finished_at=timestamp(), message='档案正在由另一项补采或全A日更写入，请等待后继续；原数据保留')
            return 0

    def run_unlocked(self):
        if shutil.disk_usage(self.root).free < 8 * 1024**3:
            self.save(state='failed', message='可用磁盘不足8GB，未启动全量历史补采；请先安排存储空间')
            return 1
        try:
            descriptor = os.open(self.lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            previous = load(self.lock_path, {})
            pid = previous.get('pid')
            alive = False
            if pid:
                if os.name == 'nt':
                    import ctypes
                    from ctypes import wintypes
                    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
                    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
                    kernel.OpenProcess.restype = wintypes.HANDLE
                    handle = kernel.OpenProcess(0x1000, False, int(pid))
                    if handle:
                        exit_code = wintypes.DWORD()
                        kernel.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
                        kernel.GetExitCodeProcess(handle, ctypes.byref(exit_code))
                        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
                        kernel.CloseHandle(handle)
                        alive = exit_code.value == 259
                else:
                    try:
                        os.kill(int(pid), 0)
                        alive = True
                    except (OSError, ValueError):
                        pass
            if alive:
                raise RuntimeError('已有历史补采工作进程，不启动重复任务')
            self.lock_path.unlink(missing_ok=True)
            descriptor = os.open(self.lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        with os.fdopen(descriptor, 'w', encoding='utf-8') as stream:
            json.dump({'pid': os.getpid(), 'run_id': self.state['run_id'], 'started_at': timestamp()}, stream)
        self.save()
        beating = threading.Thread(target=self.heartbeat, daemon=True)
        beating.start()
        try:
            stocks = self.source_tables()
            with ThreadPoolExecutor(max_workers=self.workers) as executor:
                pending, iterator = {}, iter(stocks)
                def submit():
                    if self.paused():
                        return
                    try:
                        stock = next(iterator)
                    except StopIteration:
                        return
                    pending[executor.submit(self.one, stock)] = stock
                for _ in range(self.workers):
                    submit()
                while pending:
                    done, _ = wait(pending, timeout=2, return_when=FIRST_COMPLETED)
                    for future in done:
                        stock = pending.pop(future)
                        try:
                            result = future.result()
                        except Paused:
                            continue
                        except Exception as error:
                            result = {'state': 'failed', 'code': stock['code'], 'name': stock['name'], 'errors': [{'reason': str(error)[:300]}]}
                        with self.lock:
                            self.state['processed'] += 1
                            if result['state'] == 'downloaded':
                                self.state['downloaded'] += 1
                                supplements = result.get('supplements', [])
                                self.state['rows'] += result['rows'] + sum(item['rows'] for item in supplements)
                                self.state['supplement_rows'] += sum(item['rows'] for item in supplements)
                                self.state['quarantined_rows'] += result.get('quarantined_rows', 0)
                                self.state['boundary_pending'] += int(result.get('coverage_start_matches', result.get('start_matches')) is False or result.get('coverage_end_matches', result.get('end_matches')) is False)
                                self.state['reused'] += int(result.get('reused', False))
                                for year, count in result['years'].items():
                                    self.state['years'][year] = self.state['years'].get(year, 0) + count
                                for item in supplements:
                                    for year, count in item['years'].items():
                                        self.state['years'][year] = self.state['years'].get(year, 0) + count
                            elif result['state'] == 'nontrading':
                                self.state['nontrading'] += 1
                            else:
                                self.state['failed'] += 1
                                self.state['recent_failures'] = (self.state['recent_failures'] + [result])[-12:]
                            self.save(message=f"真实日线补采：{self.state['processed']}/{self.state['total']}只；已下载{self.state['downloaded']}，失败{self.state['failed']}。")
                        submit()
            if self.paused():
                self.save(state='paused', finished_at=timestamp(), message='任务已暂停，已下载文件保留；可从平台继续未完成项目。')
            else:
                self.save(state='verifying', message='下载队列处理完毕，正在逐文件核对SHA-256和年度计数。')
                from audit_history_backfill import audit
                verification = audit(self.root, allow_verifying=True)
                issues = verification['integrity_errors']
                self.save(state='partial' if self.state['failed'] or issues else 'finished', finished_at=timestamp(), message=f"本轮补采与文件核验结束：{self.state['downloaded']}只取得真实历史，{self.state['failed']}只来源未返回可用记录；文件完整性问题{issues}项，起止边界待核对{verification['boundary_pending']}只。历史状态与正式回测准入须另行核验。")
        except Paused:
            self.save(state='paused', finished_at=timestamp(), message='任务已暂停，已完成数据保留。')
        except Exception as error:
            self.save(state='failed', finished_at=timestamp(), message='补采中止：' + str(error)[:500])
        finally:
            self.stop.set()
            atomic(self.runtime / 'runs' / (self.state['run_id'] + '.json'), self.state)
            for context in self.contexts:
                try:
                    context.close()
                except Exception:
                    pass
            if load(self.lock_path, {}).get('run_id') == self.state['run_id']:
                self.lock_path.unlink(missing_ok=True)
        return 0 if self.state['state'] in ['finished', 'partial', 'paused'] else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', required=True)
    parser.add_argument('--workers', type=int, default=3, choices=range(1, 5))
    parser.add_argument('--interval', type=float, default=.18)
    parser.add_argument('--limit', type=int)
    parser.add_argument('--review-edges', action='store_true', help='核对起止边界并尝试腾讯真实补充记录，不伪造停牌或缺失日期')
    args = parser.parse_args()
    if args.interval < .1:
        parser.error('最小请求间隔为0.1秒')
    return Downloader(args.root, args.workers, args.interval, args.limit, args.review_edges).run()


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
    code = main()
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(code)
