"""Bounded current-provider daily updates, published as immutable overlays.

Never rewrite the historical base, source archives, accounts or minute caches.
The per-stock blobs become visible together only after the index is replaced.
"""
from __future__ import annotations

import argparse
import copy
import gzip
import hashlib
import json
import math
import os
import re
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path

import requests

from backfill_after_hours import parse_payload, symbol
from build_unified_paper_history import encode, same_prices, same_volume, validate
from market_data_refresh import refresh_lock
from daily_fetch_policy import DailyFetchPolicy

TZ = timezone(timedelta(hours=8))
TX = 'tencent.extended.daily.raw'
SINA = 'sina.KC_MarketDataService.getKLineData'
FIELDS = ('amount', 'turnoverRate', 'after_hours_volume_shares', 'afterHoursAmount',
          'previous_close', 'change_amount', 'change_pct', 'amplitude_pct', 'official_previous_close')


def sha(data):
    return hashlib.sha256(data).hexdigest()


def load(path, fallback=None):
    try:
        return json.loads(Path(path).read_text('utf-8-sig'))
    except FileNotFoundError:
        return fallback


def load_index(folder):
    value = load(folder / 'index.json', {'schema': 'mquant.daily-update-index.v1', 'codes': {}})
    if value.get('schema') != 'mquant.daily-update-index.v1' or not isinstance(value.get('codes'), dict):
        raise ValueError('已有日增量索引格式无效')
    for code, entry in value['codes'].items():
        if not re.fullmatch(r'\d{6}', code) or not isinstance(entry, dict) or not re.fullmatch(r'[a-f0-9]{64}', entry.get('sha256', '')) or entry.get('file') != f"overlays/{code}.{entry['sha256']}.json":
            raise ValueError('已有日增量索引路径或哈希无效')
    return value


def pending_receipt_entry(folder, code, target, base_hash, receipt, base_rows):
    """Recover a verified immutable result that had not reached the batch index."""
    fingerprint = receipt.get('fingerprint') or {}
    digest = fingerprint.get('overlay')
    if (receipt.get('state') != 'fresh' or receipt.get('code') != code or
            fingerprint.get('base') != base_hash or not isinstance(digest, str) or
            not re.fullmatch(r'[a-f0-9]{64}', digest)):
        return None
    filename = f'overlays/{code}.{digest}.json'
    try:
        payload = (Path(folder) / filename).read_bytes()
    except FileNotFoundError:
        return None
    if sha(payload) != digest:
        raise ValueError('断点回执覆盖层SHA-256不符，不能复用')
    overlay = json.loads(payload)
    if (overlay.get('schema') != 'mquant.daily-update-overlay.v1' or overlay.get('code') != code or
            overlay.get('base_sha256') != base_hash or overlay.get('checked_through') != target or
            overlay.get('adjust') != 'none' or overlay.get('volume_unit') != 'shares' or overlay.get('amount_unit') != 'yuan'):
        raise ValueError('断点回执覆盖层的来源、日期或单位不符')
    _, observed, conflicts = merge_rows(base_rows, overlay['rows'], {})
    if conflicts or target not in observed or max(observed) != target or receipt.get('data_date') != target or receipt.get('rows') != len(observed):
        raise ValueError('断点回执与实际K线不一致，不能复用')
    return {'file': filename, 'sha256': digest, 'as_of': target, 'rows': len(observed)}


def atomic(path, value, binary=False):
    path = Path(path); path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    try:
        temp.write_bytes(value if binary else encode(value))
        for attempt in range(7):
            try:
                os.replace(temp, path); break
            except PermissionError:
                if attempt == 6:
                    raise
                time.sleep(.025 * 2 ** attempt)
    finally:
        temp.unlink(missing_ok=True)


def number(value):
    if value is None or isinstance(value, bool) or str(value).strip() == '':
        raise ValueError('Missing source value')
    n = float(value)
    if not math.isfinite(n) or n < 0:
        raise ValueError('Invalid source number')
    return n


def closed_target(dates, now, completed_after='16:30'):
    today = now.astimezone(TZ).date().isoformat()
    if not dates or max(dates) < today:
        raise ValueError('交易日历不足，未确认最近闭合交易日')
    eligible = [d for d in dates if d < today or d == today and now.astimezone(TZ).strftime('%H:%M') >= completed_after]
    if not eligible:
        raise ValueError('没有已闭合交易日')
    return max(eligible)


def board(code):
    return 'star' if code.startswith(('688', '689')) else 'chinext' if code.startswith('30') else 'sh' if code.startswith('60') else 'sz' if code.startswith('00') else 'bj'


def select_stocks(stocks, size):
    """Stable nested stages, including every board before filling the daily pool."""
    ordered = sorted(stocks, key=lambda s: (s.get('priority', 1), not s.get('daily', False), s['code']))
    selected, seen = [], set()
    for group in ('sh', 'sz', 'chinext', 'star', 'bj'):
        for stock in [s for s in ordered if board(s['code']) == group][:3]:
            selected.append(stock); seen.add(stock['code'])
    selected.extend(s for s in ordered if s['code'] not in seen)
    return selected if not size else selected[:min(size, len(selected))]


def stage_for(rollout, target, stages):
    index = min(int(rollout.get('stage_index', 0)), len(stages) - 1)
    if rollout.get('promoted_on') == target:
        index = int(rollout.get('previous_stage_index', index))
    return index, stages[index]


def advance_stage(rollout, target, stage, passed, stages, required=3):
    value = copy.deepcopy(rollout)
    # Retries and next-morning verification of one date never count as new days.
    if value.get('last_counted_date', '') > target or value.get('last_counted_date') == target and (value.get('last_counted_passed') or not passed):
        return value
    value.update(last_counted_date=target, last_counted_passed=passed, stage_index=stage)
    value['successful_days'] = value.get('successful_days', 0) + 1 if passed else 0
    if value['successful_days'] >= required and stage + 1 < len(stages):
        value.update(previous_stage_index=stage, stage_index=stage + 1, promoted_on=target, successful_days=0)
    return value


def expand_stage(rollout, previous, target, stages, at):
    stage, size = stage_for(rollout, target, stages)
    total = previous.get('universe_total', 0)
    if (previous.get('state') != 'ready' or not previous.get('scope_complete') or
            previous.get('checked_date') != target or previous.get('stage_index', 0) != stage):
        raise ValueError('请先完成最近交易日的当前阶段日 K 核验，再扩量')
    if previous.get('universe_review', {}).get('complete') is not True:
        raise ValueError('交易所名单尚未完整核验，暂不能扩量')
    if stage + 1 >= len(stages) or not size or not total or previous.get('stage_size', 0) >= total:
        raise ValueError('当前已覆盖可用名单，没有下一扩量阶段')
    value = copy.deepcopy(rollout)
    value.update(stage_index=stage + 1, previous_stage_index=stage, promoted_on=None,
                 successful_days=0, last_counted_date='', last_counted_passed=False)
    event = {'at': at, 'target': target, 'from_size': previous['stage_size'],
             'to_size': min(stages[stage + 1] or total, total), 'reason': '用户手动扩到下一阶段'}
    value['manual_expansions'] = [*value.get('manual_expansions', []), event][-20:]
    return value


def parse_tx(raw, code, target, calendar):
    text = raw.decode('utf-8'); payload = json.loads(text[text.index('{'):text.rindex('}') + 1])
    block = payload.get('data', {}).get(symbol(code), {})
    records = block.get('day')
    if not isinstance(records, list) or len(records) > 1250:
        raise ValueError('腾讯缺少指定证券的不复权日线或返回超限')
    rows, previous, seen = {}, None, set()
    for item in records:
        if not isinstance(item, list) or len(item) < 9:
            raise ValueError('腾讯日线字段不完整')
        d = item[0]
        if date.fromisoformat(d).isoformat() != d or d in seen:
            raise ValueError('来源日期无效或重复')
        seen.add(d)
        if d > target:
            continue
        if d not in calendar:
            raise ValueError('来源日期不在交易日历')
        shares = Decimal(str(item[5])) * (1 if code.startswith(('688', '689')) else 100)
        if not shares.is_finite() or shares < 0 or shares != shares.to_integral_value():
            raise ValueError('腾讯成交量不能转换为整数股')
        row = {'d': d, **{k: number(item[i]) for k, i in [('o', 1), ('c', 2), ('h', 3), ('l', 4)]},
               'volume_shares': int(shares), 'amount': float(Decimal(str(item[8])) * 10000),
               'turnoverRate': number(item[7]), 'source': TX}
        validate(row)
        if row['volume_shares'] and not row['l'] * .98 <= row['amount'] / row['volume_shares'] <= row['h'] * 1.02:
            raise ValueError('成交额/成交股数与价格范围不一致，隔离复核')
        if previous:
            row['_source_previous_close'] = previous
        previous = row['c']; rows[d] = row
    return rows, records


def parse_sina(raw, target, calendar, start=None):
    records = parse_payload(raw.decode('utf-8'))
    if len(records) > 20000:
        raise ValueError('新浪日线返回超限')
    rows, seen = {}, set()
    for raw_row in records:
        d = raw_row['d']
        if date.fromisoformat(d).isoformat() != d or d in seen:
            raise ValueError('新浪日期重复或无效')
        seen.add(d)
        if d > target or d not in calendar or start and d < start:
            continue
        volume = number(raw_row['v'])
        if not volume.is_integer():
            raise ValueError('新浪成交股数不是整数')
        # Explicit zero placeholders are evidence, never invented traded candles.
        if not volume:
            continue
        row = {'d': d, **{k: number(raw_row[k]) for k in ('o', 'h', 'l', 'c')},
               'volume_shares': int(volume), 'source': SINA}
        pv, pa = raw_row.get('pv'), raw_row.get('pa')
        if pv is not None and pa is not None:
            pv, pa = number(pv), number(pa)
            if not pv.is_integer() or (pv == 0) != (pa == 0) or abs(pv * row['c'] - pa) > 1.01:
                raise ValueError('新浪盘后量额单位或收盘价关系无效')
            row.update(after_hours_volume_shares=int(pv), afterHoursAmount=pa)
        validate(row); rows[d] = row
    return rows, records


def combine(tx, sina, start, target):
    rows, conflicts = {}, []
    for d in sorted(set(tx) | set(sina)):
        if not start <= d <= target:
            continue
        a, b = tx.get(d), sina.get(d)
        if a and b and (not same_prices(a, b) or not same_volume(a, b)):
            conflicts.append({'date': d, 'reason': '腾讯与新浪同日OHLCV不一致'}); continue
        row = copy.deepcopy(b or a)
        if a:
            for field in ('amount', 'turnoverRate', '_source_previous_close'):
                if a.get(field) is not None:
                    row[field] = a[field]
            row.setdefault('fieldSources', {}).update(amount=TX, turnoverRate=TX)
        if b and b.get('afterHoursAmount') is not None:
            row.setdefault('fieldSources', {}).update(after_hours_volume_shares=SINA, afterHoursAmount=SINA)
        validate(row); rows[d] = row
    return rows, conflicts


def merge_rows(base, prior, incoming):
    originals = {r['d']: r for r in base}
    known = {r['d']: copy.deepcopy(r) for r in base}
    changed, conflicts = {}, []
    for candidate in [*prior, *[incoming[d] for d in sorted(incoming)]]:
        row = copy.deepcopy(candidate); d = row['d']; old = known.get(d)
        if old:
            if not same_prices(old, row) or not same_volume(old, row):
                conflicts.append({'date': d, 'reason': '新旧日线OHLCV冲突，保留原值'}); continue
            for field in FIELDS:
                if old.get(field) is None and row.get(field) is not None:
                    old[field] = row[field]
                    if field in row.get('fieldSources', {}):
                        old.setdefault('fieldSources', {})[field] = row['fieldSources'][field]
            row = old
        else:
            previous = next((known[k]['c'] for k in sorted(known, reverse=True) if k < d), row.get('_source_previous_close'))
            if previous:
                row.update(previous_close=previous, change_amount=round(row['c'] - previous, 8),
                           change_pct=(row['c'] / previous - 1) * 100, amplitude_pct=(row['h'] - row['l']) / previous * 100)
            row.pop('_source_previous_close', None); known[d] = row
        validate(row)
        original = originals.get(d)
        if original != row:
            changed[d] = copy.deepcopy(row)
    return [changed[d] for d in sorted(changed)], known, conflicts


def refresh_universe(root, target, library):
    """Current installed exchange-list adapters; preserve the old library on failure."""
    import akshare as ak
    from history_backfill import iso_date
    jobs = [('sh', lambda: ak.stock_info_sh_name_code(symbol='主板A股'), '证券代码', '证券简称', '上市日期'),
            ('star', lambda: ak.stock_info_sh_name_code(symbol='科创板'), '证券代码', '证券简称', '上市日期'),
            ('sz', lambda: ak.stock_info_sz_name_code(symbol='A股列表'), 'A股代码', 'A股简称', 'A股上市日期'),
            ('bj', lambda: ak.stock_info_bj_name_code(), '证券代码', '证券简称', '上市日期')]
    records, notes = {}, []
    original = requests.sessions.Session.request
    def bounded(session, *args, **kwargs):
        if kwargs.get('timeout') is None:
            kwargs['timeout'] = (5, 12)
        return original(session, *args, **kwargs)
    requests.sessions.Session.request = bounded
    try:
        for group, fn, code_key, name_key, date_key in jobs:
            try:
                frame = fn(); accepted = 0
                if code_key not in frame or name_key not in frame:
                    raise ValueError('上市名单字段变化')
                for row in frame.to_dict('records'):
                    code = str(row[code_key]).split('.')[0].zfill(6)
                    if not re.fullmatch(r'(?:00|30|60|68|92|43|8[37])\d{4}', code):
                        continue
                    listed = iso_date(row.get(date_key))
                    if listed and listed > target:
                        continue
                    records[code] = {'code': code, 'name': str(row[name_key]), 'listed_date': listed}; accepted += 1
                if not accepted:
                    raise ValueError('上市名单为空')
                notes.append({'source': group, 'state': 'received', 'rows': accepted})
            except Exception as error:
                notes.append({'source': group, 'state': 'unavailable', 'reason': str(error)[:160]})
    finally:
        requests.sessions.Session.request = original
    old_count = len(library['stocks'])
    complete = len(notes) == 4 and all(n['state'] == 'received' for n in notes) and len(records) >= old_count * .8
    if not complete:
        return library, library['stocks'], {'complete': False, 'sources': notes, 'note': '名单来源未完整通过，沿用现有股票库，暂停扩量'}
    updated = copy.deepcopy(library); existing = {s['code']: s for s in library['stocks']}
    additions = [{**r, 'daily': False, 'quote': False, 'minute': False, 'audit': False, 'priority': 1} for code, r in records.items() if code not in existing]
    if additions:
        updated['stocks'].extend(additions); updated['version'] += 1
        updated['updated_at'] = datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
        updated['reason'] = '收盘后日更核验交易所名单，新增备用证券，保留原采集名单与历史名称'
        atomic(root / 'platform/quant-factor-platform/config/stock-library.json', (json.dumps(updated, ensure_ascii=False, indent=2) + '\n').encode('utf-8'), binary=True)
    all_by_code = {s['code']: s for s in updated['stocks']}
    return updated, [all_by_code[code] for code in sorted(records)], {'complete': True, 'sources': notes, 'added': len(additions)}


class Http:
    def __init__(self, interval=.6, stop=None):
        self.interval, self.lock, self.local = max(.6, float(interval)), threading.Lock(), threading.local()
        self.schedule_lock = threading.Lock()
        self.next = 0.; self.failures = 0; self.requests = 0; self.stop = stop or threading.Event()
        self.source_errors = 0; self.successes = 0; self.throttled = False

    def get(self, url, params=None):
        with self.schedule_lock:
            if self.stop.is_set():
                raise RuntimeError('来源已熔断或任务暂停')
            delay = self.next - time.monotonic()
            if delay > 0:
                time.sleep(delay)
            if self.stop.is_set():
                raise RuntimeError('来源已熔断或任务暂停')
            self.next = time.monotonic() + self.interval
            with self.lock:
                self.requests += 1
        if not hasattr(self.local, 'session'):
            self.local.session = requests.Session()
            self.local.session.headers.update({'User-Agent': 'Mozilla/5.0', 'Referer': 'https://finance.sina.com.cn/'})
        try:
            response = self.local.session.get(url, params=params, timeout=(5, 20))
            if response.status_code in (403, 429):
                with self.lock:
                    self.throttled = True
                self.stop.set()
            response.raise_for_status()
            if len(response.content) > 4_000_000:
                raise ValueError('来源响应超过4MB')
            with self.lock:
                self.failures = 0
                self.successes += 1
            return response.content
        except Exception:
            with self.lock:
                self.failures += 1
                self.source_errors += 1
                if self.failures >= 5:
                    self.stop.set()
            raise

    def metrics(self):
        with self.lock:
            return {'requests': self.requests, 'successes': self.successes,
                    'source_errors': self.source_errors, 'throttled': self.throttled,
                    'global_interval_seconds': self.interval}


class DailyUpdate:
    def __init__(self, root, now=None, verify=False, automatic=False, expand=False):
        self.root = Path(root).resolve(); self.now = now or datetime.now(TZ)
        self.config = load(self.root / 'platform/quant-factor-platform/config/all-market-data.json', {})
        self.runtime = self.root / 'outputs/live-market-data'
        self.folder = self.runtime / 'all-market-daily'; self.folder.mkdir(parents=True, exist_ok=True)
        self.overlay = self.runtime / 'daily-updates'
        if automatic and expand:
            raise ValueError('自动日更不能触发手动扩量')
        self.run_id = uuid.uuid4().hex; self.verify = verify; self.automatic = automatic; self.expand = expand; self.stop = threading.Event()
        self.deadline = time.monotonic() + min(3, max(.1, float(self.config.get('max_runtime_hours', 2.5)))) * 3600
        self.http = Http(max(.6, float(self.config.get('source_interval_seconds', .6))), self.stop)
        self.fetch_policy = DailyFetchPolicy(self.config)
        self.calendar = set(load(self.runtime / 'calendar.json', {'dates': []})['dates'])
        if not self.calendar or max(self.calendar) < self.now.astimezone(TZ).date().isoformat():
            import akshare as ak
            original = requests.sessions.Session.request
            def bounded(session, *args, **kwargs):
                if kwargs.get('timeout') is None:
                    kwargs['timeout'] = (5, 12)
                return original(session, *args, **kwargs)
            requests.sessions.Session.request = bounded
            try:
                dates = sorted({str(d)[:10] for d in ak.tool_trade_date_hist_sina()['trade_date']})
                for d in dates:
                    if date.fromisoformat(d).isoformat() != d:
                        raise ValueError('日历日期无效')
                if not dates or max(dates) < self.now.date().isoformat():
                    raise ValueError('来源尚未提供足够的未来交易日历')
                atomic(self.runtime / 'calendar.json', {'source': 'sina.trade_calendar.via_akshare', 'dates': dates})
                self.calendar = set(dates)
            finally:
                requests.sessions.Session.request = original
        self.target = closed_target(self.calendar, self.now, self.config.get('completed_bar_after', '16:30'))
        self.library = load(self.root / 'platform/quant-factor-platform/config/stock-library.json')
        self.stages = self.config.get('stage_sizes', [50, 100, 500, 1000, 0])
        self.rollout = load(self.folder / 'rollout.json', {})
        self.stage, self.size = stage_for(self.rollout, self.target, self.stages)
        self.stocks = select_stocks(self.library['stocks'], self.size)
        self.index = load_index(self.overlay)
        self.state = {'schema': 'all-market-daily.v1', 'mode': 'unified-incremental', 'state': 'running', 'pid': os.getpid(),
                      'run_id': self.run_id, 'started_at': self.now.isoformat(), 'expected_date': self.target,
                      'stage_index': self.stage, 'stage_size': len(self.stocks), 'universe_total': len(self.library['stocks']),
                      'universe_complete': False, 'scope_complete': False, 'coverage': {'total': len(self.stocks), 'processed': 0, 'fresh': 0, 'stale': 0, 'failed': 0},
                      'recent_failures': [], 'added_bars': 0, 'filled_fields': 0, 'base_files_changed': 0}
        self.lock = threading.Lock()

    def persist(self):
        self.state['heartbeat_at'] = datetime.now(TZ).isoformat()
        self.state['fetch_policy'] = self.fetch_policy.snapshot()
        if hasattr(self.http, 'metrics'):
            self.state['network'] = self.http.metrics()
        atomic(self.folder / 'status.json', self.state)

    def publish_paper(self, results, index):
        path = self.runtime / 'paper-market/daily-records.json'
        saved = load(path, {'schema': 'mquant.paper-daily-records.v1', 'codes': {}})
        if saved.get('schema') != 'mquant.paper-daily-records.v1' or not isinstance(saved.get('codes'), dict):
            raise ValueError('模拟盘日 K 记录索引无效，保留此前记录')
        records = copy.deepcopy(saved['codes']); published = []; stamp = datetime.now(TZ).isoformat()
        for result in results:
            if result['state'] != 'fresh':
                continue
            code = result['code']; fingerprint = result.get('fingerprint', {})
            base = self.runtime / 'unified-history' / (code + '.json')
            actual = sha(base.read_bytes()) if base.exists() else None
            entry = index['codes'].get(code)
            if actual != fingerprint.get('base') or (entry.get('sha256') if entry else None) != fingerprint.get('overlay'):
                raise ValueError(code + ' 的合并日 K 在发布前发生变化，等待重新核验')
            records[code] = {'code': code, 'name': result['name'], 'run_id': self.run_id,
                             'checked_through': self.target, 'data_date': result['data_date'],
                             'rows': result['rows'], 'checked_at': stamp, 'reused': result.get('reused', False),
                             'fingerprint': fingerprint, 'evidence': result.get('evidence')}
            published.append(code)
        saved.update(codes=records, last_run=self.run_id, updated_at=stamp, target=self.target,
                     last_codes=sorted(published))
        atomic(path, saved)
        return {'state': 'published', 'run_id': self.run_id, 'stocks': len(published),
                'total_stocks': len(records), 'target': self.target, 'at': stamp}

    def one(self, stock):
        code = stock['code']
        if self.stop.is_set() or time.monotonic() >= self.deadline or load(self.folder / 'control.json', {}).get('pause'):
            self.stop.set(); return {'code': code, 'state': 'failed', 'reason': '任务暂停或来源熔断'}
        base_path = self.runtime / 'unified-history' / (code + '.json')
        try:
            base_bytes = base_path.read_bytes(); saved = json.loads(base_bytes); base_hash = sha(base_bytes)
        except FileNotFoundError:
            saved = {'rows': []}; base_hash = None
        base = saved['rows']
        prior, entry = [], self.index.get('codes', {}).get(code)
        if entry:
            path = (self.overlay / entry['file']).resolve()
            if self.overlay.resolve() not in path.parents or sha(path.read_bytes()) != entry['sha256']:
                raise ValueError('已有日增量路径或哈希无效')
            prior_saved = load(path)
            if prior_saved.get('code') != code or prior_saved.get('base_sha256') != base_hash:
                raise ValueError('已有日增量与当前历史基包不匹配，等待重核')
            prior = prior_saved['rows']
        _, before, old_conflicts = merge_rows(base, prior, {})
        previous_result = load(self.folder / 'receipts' / (self.target + '-' + code + '.json'), {})
        fingerprint = {'base': base_hash, 'overlay': entry.get('sha256') if entry else None}
        if not self.verify and previous_result.get('state') == 'fresh' and previous_result.get('fingerprint') == fingerprint and self.target in before and not old_conflicts:
            return {**previous_result, 'added_bars': 0, 'filled_fields': 0, 'reused': True, '_entry': entry}
        if not self.verify and previous_result.get('fingerprint') != fingerprint and (not entry or entry.get('as_of', '') <= self.target):
            recovered = pending_receipt_entry(self.overlay, code, self.target, base_hash, previous_result, base)
            if recovered:
                return {**previous_result, 'added_bars': 0, 'filled_fields': 0, 'reused': True, 'restored_receipt': True, '_entry': recovered}
        # Request enough recent bars to cross-check overlap; extend only for real gaps.
        last = max(before) if before else self.target
        start = min(last, (date.fromisoformat(self.target) - timedelta(days=14)).isoformat())
        tx, sina, errors, evidence = {}, {}, [], {}
        for provider in ('tencent', 'sina'):
            if self.stop.is_set():
                break
            try:
                if provider == 'tencent':
                    days = min(1250, max(20, (date.fromisoformat(self.target) - date.fromisoformat(start)).days + 5))
                    raw = self.http.get('https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get',
                                        {'_var': 'kline_daily', 'param': f'{symbol(code)},day,{start},{self.target},{days},', 'r': '0.8205512681390605'})
                    tx, records = parse_tx(raw, code, self.target, self.calendar)
                    subset = [r for r in records if start <= r[0] <= self.target]
                else:
                    url = f'https://quotes.sina.cn/cn/api/jsonp.php/var%20_{symbol(code)}{self.target.replace("-", "_")}=/KC_MarketDataService.getKLineData'
                    raw = self.http.get(url, {'symbol': symbol(code)})
                    sina, records = parse_sina(raw, self.target, self.calendar, start)
                    subset = [r for r in records if start <= r['d'] <= self.target]
                evidence[provider] = {'full_response_sha256': sha(raw), 'response_rows': len(records), 'rows': subset}
            except Exception as error:
                errors.append(provider + ': ' + str(error)[:180])
        incoming, conflicts = combine(tx, sina, start, self.target)
        changed, merged, collisions = merge_rows(base, prior, incoming)
        conflicts += old_conflicts + collisions
        proof = {'code': code, 'target': self.target, 'received_at': datetime.now(TZ).isoformat(), 'sources': evidence, 'errors': errors}
        proof_path = self.overlay / 'evidence' / self.run_id / (code + '.json.gz')
        atomic(proof_path, gzip.compress(encode(proof), mtime=0), binary=True)
        target_row = merged.get(self.target)
        core_ok = self.target in incoming and not conflicts
        applicable_after = (board(code) == 'star' and self.target >= '2019-07-22' or board(code) == 'chinext' and self.target >= '2020-08-24' or board(code) in ('sh', 'sz') and self.target >= '2026-07-06')
        fields_ok = bool(target_row and target_row.get('amount') is not None and target_row.get('turnoverRate') is not None and
                         (not applicable_after or target_row.get('after_hours_volume_shares') is not None and target_row.get('afterHoursAmount') is not None))
        result = {'code': code, 'name': stock['name'], 'state': 'fresh' if core_ok and fields_ok else 'stale' if target_row or incoming else 'failed',
                  'data_date': max(merged, default=None), 'rows': len(merged), 'added_bars': len(set(merged) - set(before)),
                  'filled_fields': sum(before.get(d, {}).get(k) is None and r.get(k) is not None for d, r in merged.items() if d in before for k in FIELDS),
                  'field_complete': fields_ok, 'conflicts': conflicts, 'provider_errors': errors,
                  'reason': '' if core_ok and fields_ok else '目标日行情或量额字段待核实；未凭空认定停牌',
                  'evidence': str(proof_path.relative_to(self.runtime)), 'reused': False}
        if changed and not collisions:
            overlay = {'schema': 'mquant.daily-update-overlay.v1', 'code': code, 'name': stock['name'], 'adjust': 'none',
                       'volume_unit': 'shares', 'amount_unit': 'yuan', 'target_start': saved.get('target_start', '2021-12-06'),
                       'as_of': max(merged), 'checked_through': self.target, 'run_id': self.run_id, 'rows': changed,
                       'base_sha256': base_hash,
                       'evidence_file': str(proof_path.relative_to(self.runtime)), 'evidence_sha256': sha(proof_path.read_bytes())}
            payload = encode(overlay); digest = sha(payload); relative = 'overlays/' + code + '.' + digest + '.json'
            atomic(self.overlay / relative, payload, binary=True)
            result['_entry'] = {'file': relative, 'sha256': digest, 'as_of': overlay['as_of'], 'rows': len(merged)}
        else:
            result['_entry'] = entry
        result['fingerprint'] = {'base': base_hash, 'overlay': result['_entry'].get('sha256') if result['_entry'] else None}
        atomic(self.folder / 'receipts' / (self.target + '-' + code + '.json'), {k: v for k, v in result.items() if not k.startswith('_')})
        return result

    def run(self):
        results = []
        with refresh_lock(self.folder):
            # The OS task and web scheduler may race; reload publication state under the lock.
            self.index = load_index(self.overlay)
            self.rollout = load(self.folder / 'rollout.json', {})
            if self.expand:
                self.rollout = expand_stage(self.rollout, load(self.folder / 'status.json', {}), self.target,
                                            self.stages, self.now.isoformat())
                atomic(self.folder / 'rollout.json', self.rollout)
            self.stage, self.size = stage_for(self.rollout, self.target, self.stages)
            self.stocks = select_stocks(self.library['stocks'], self.size)
            self.state.update(stage_index=self.stage, stage_size=len(self.stocks))
            self.state['coverage']['total'] = len(self.stocks)
            if self.automatic:
                today = self.now.astimezone(TZ).date().isoformat(); clock = self.now.astimezone(TZ).strftime('%H:%M')
                if today in self.calendar and ('09:15' <= clock < self.config.get('completed_bar_after', '16:30') or self.target == today and clock < self.config.get('schedule_time', '18:30')):
                    return {'state': 'skipped', 'message': '等待收盘后日更时段'}
                previous = load(self.folder / 'status.json', {})
                if previous.get('checked_date') == self.target and previous.get('scope_complete') and previous.get('stage_index', 0) == self.stage:
                    return {'state': 'skipped', 'message': '该交易日本阶段已通过，不重复采集'}
                schedule = load(self.folder / 'scheduler.json', {}); key = today + ':' + self.target
                attempts = schedule.get('attempts', 0) if schedule.get('key') == key else 0
                next_retry = schedule.get('next_retry_at') if schedule.get('key') == key else None
                if attempts >= self.config.get('max_auto_attempts_per_day', 3) or next_retry and datetime.fromisoformat(next_retry) > self.now:
                    return {'state': 'skipped', 'message': '等待日更重试窗口或已达当日重试上限'}
                atomic(self.folder / 'scheduler.json', {'key': key, 'attempts': attempts + 1, 'last_started_at': self.now.isoformat(),
                       'next_retry_at': (self.now + timedelta(minutes=self.config.get('retry_interval_minutes', 30))).isoformat()})
            if load(self.folder / 'control.json', {}).get('pause'):
                return {'state': 'paused', 'message': '自动日更已暂停'}
            atomic(self.folder / 'worker-lock.json', {'pid': os.getpid(), 'run_id': self.run_id})
            self.persist()
            last_checkpoint = 0
            def checkpoint():
                nonlocal last_checkpoint
                public_rows = [{k: v for k, v in item.items() if not k.startswith("_")} for item in results]
                atomic(self.folder / "checkpoints" / (self.run_id + ".json"), {"schema": "mquant.daily-checkpoint.v1", "run_id": self.run_id, "expected_date": self.target, "coverage": copy.deepcopy(self.state["coverage"]), "stocks": public_rows})
                last_checkpoint = time.monotonic()
            try:
                master = load(self.folder / 'universe.json', {})
                if self.config.get('refresh_universe', True) and master.get('checked_date') != self.target:
                    self.library, active, review = refresh_universe(self.root, self.target, self.library)
                    master = {'checked_date': self.target, 'stocks': active, **review}
                    atomic(self.folder / 'universe.json', master)
                active = master.get('stocks') or self.library['stocks']
                self.stocks = select_stocks(active, self.size)
                self.state.update(stage_size=len(self.stocks), universe_total=len(active), universe_review={k:v for k,v in master.items() if k!='stocks'})
                self.state['coverage']['total'] = len(self.stocks)
                with ThreadPoolExecutor(max_workers=self.fetch_policy.requested) as pool:
                    queue = iter(self.stocks)
                    futures = {}
                    def fill_queue():
                        while len(futures) < self.fetch_policy.workers and not self.stop.is_set():
                            stock = next(queue, None)
                            if stock is None:
                                break
                            futures[pool.submit(self.one, stock)] = stock
                    fill_queue()
                    while futures:
                        completed, _ = wait(futures, return_when=FIRST_COMPLETED)
                        for future in completed:
                            stock = futures.pop(future)
                            try:
                                result = future.result()
                            except Exception as error:
                                result = {'code': stock['code'], 'name': stock['name'], 'state': 'failed', 'reason': str(error)[:220]}
                            results.append(result); count = self.state['coverage']; count['processed'] += 1; count[result['state']] += 1
                            self.state['added_bars'] += result.get('added_bars', 0); self.state['filled_fields'] += result.get('filled_fields', 0)
                            if result['state'] != 'fresh':
                                self.state['recent_failures'] = (self.state['recent_failures'] + [{k:v for k,v in result.items() if not k.startswith('_')}])[-20:]
                            metrics = self.http.metrics() if hasattr(self.http, 'metrics') else {'requests': self.http.requests, 'source_errors': 0}
                            self.fetch_policy.observe(result, metrics)
                            self.state['message'] = f'日更阶段{len(self.stocks)}/{len(active)}只：已检查{count["processed"]}，通过{count["fresh"]}，待核实{count["stale"]}，失败{count["failed"]}'
                            self.persist()
                            if count["processed"] % 100 == 0 or time.monotonic() - last_checkpoint >= 10:
                                checkpoint()
                        fill_queue()
                current = copy.deepcopy(self.index)
                for result in results:
                    if result.get('_entry'):
                        current['codes'][result['code']] = result['_entry']
                current.update(updated_at=datetime.now(TZ).isoformat(), last_run=self.run_id)
                atomic(self.overlay / 'index.json', current)
                self.state['paper_publication'] = self.publish_paper(results, current)
                count = self.state['coverage']; passed = count['fresh'] == count['total'] and not self.stop.is_set()
                promotion_ok = passed and (master.get('complete') is True or self.config.get('refresh_universe') is False)
                rollout = advance_stage(self.rollout, self.target, self.stage, promotion_ok, self.stages, self.config.get('successful_days_per_stage', 3))
                atomic(self.folder / 'rollout.json', rollout)
                self.state.update(state='paused' if self.stop.is_set() else 'ready' if passed else 'partial', checked_date=self.target,
                                  scope_complete=passed, universe_complete=passed and master.get('complete') is True and len(self.stocks) == len(active),
                                  finished_at=datetime.now(TZ).isoformat(), successful_days=rollout.get('successful_days', 0),
                                  next_stage_size=self.stages[rollout.get('stage_index', 0)], requests=self.http.requests)
                self.state['message'] += f'；已合并到模拟盘 {self.state["paper_publication"]["stocks"]} 只；历史基包、账户和分钟缓存均未改写。'
                public = [{k:v for k,v in r.items() if not k.startswith('_')} for r in results]
                atomic(self.folder / 'results.json', {'run_id': self.run_id, 'expected_date': self.target, 'stocks': public})
                atomic(self.folder / 'runs' / (self.run_id + '.json'), {**self.state, 'stocks': public})
                checkpoint()
                self.persist(); return self.state
            except Exception as error:
                self.state.update(state='failed', scope_complete=False, universe_complete=False,
                                  finished_at=datetime.now(TZ).isoformat(), message=str(error)[:300])
                self.persist()
                raise
            finally:
                if self.automatic and self.state.get('state') in ('partial', 'failed', 'paused'):
                    schedule = load(self.folder / 'scheduler.json', {})
                    schedule['next_retry_at'] = (datetime.now(TZ) + timedelta(minutes=self.config.get('retry_interval_minutes', 30))).isoformat()
                    atomic(self.folder / 'scheduler.json', schedule)
                if load(self.folder / 'worker-lock.json', {}).get('run_id') == self.run_id:
                    (self.folder / 'worker-lock.json').unlink(missing_ok=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--verify-current', action='store_true')
    parser.add_argument('--automatic', action='store_true')
    parser.add_argument('--expand-stage', action='store_true', help='当前阶段核验完成后，仅扩到下一阶段并检查')
    args = parser.parse_args()
    cfg = load(args.root / 'platform/quant-factor-platform/config/all-market-data.json', {})
    if args.automatic and not cfg.get('enabled'):
        print(json.dumps({'state': 'skipped', 'message': '收盘后日更已暂停'})); raise SystemExit(0)
    try:
        updater = DailyUpdate(args.root, verify=args.verify_current, automatic=args.automatic, expand=args.expand_stage)
        result = updater.run()
    except Exception as error:
        if isinstance(error, BlockingIOError) or '已有行情更新任务' in str(error):
            result = {'state': 'skipped', 'message': str(error)}
        else:
            result = {'state': 'failed', 'scope_complete': False, 'message': str(error)[:300]}
            folder = args.root / 'outputs/live-market-data/all-market-daily'
            try:
                with refresh_lock(folder):
                    atomic(folder / 'status.json', {**result, 'finished_at': datetime.now(TZ).isoformat()})
            except (RuntimeError, BlockingIOError):
                pass
    print(json.dumps(result, ensure_ascii=True), flush=True)
    raise SystemExit(1 if result['state'] in ('failed', 'partial') else 0)
