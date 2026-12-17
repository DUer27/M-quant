"""Manual checks using the real collectors. Only a compact diagnostic receipt is written."""
import json
import re
import subprocess
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime
from pathlib import Path

import requests

from intraday_probe import minute_endpoint
from intraday_minute_audit import audit_series
from market_data_refresh import (CHINA, ROOT, atomic_json, expected_trade_date, fetch_source,
                                 load_calendar, read_json, refresh_lock, validate_history)
from market_data_sources import DailySourceLag, SourceManager
from paper_quote_fetch import fetch_provider, retry_after_seconds

CHANNELS = {'daily': SourceManager.sources, 'quote': ('sina', 'tencent', 'eastmoney'),
            'minute': ('sina', 'eastmoney')}


def cached_object(path):
    try:
        value = read_json(path, {})
        if isinstance(value, dict):
            return value
    except (OSError, ValueError):
        pass
    return None


def calendar_dates(runtime, started):
    try:
        days = (cached_object(runtime/'calendar.json') or {}).get('dates', [])
        if (isinstance(days, list) and days and days == sorted(set(days))
                and days[-1] >= started.date().isoformat()
                and all(date.fromisoformat(day).isoformat() == day for day in days)):
            return days
    except (ValueError, TypeError):
        pass
    try:
        with tempfile.TemporaryDirectory() as temp:
            return load_calendar(Path(temp), started)
    except Exception:
        return []


def active_date(dates, now, cutoff):
    try:
        return expected_trade_date(dates, now, cutoff)
    except ValueError:
        return None


def quote_summary(feed, codes, day, now):
    rows = feed.get('data', [])
    times = [datetime.fromisoformat(r['source_time']) for r in rows]
    info = {'count': len(rows), 'total': len(codes),
            'latest': max(times).isoformat() if times else None}
    if feed.get('error'):
        kind = feed['error'].split(':', 1)[0]
        state = 'timeout' if kind in ('Timeout', 'ReadTimeout', 'ConnectTimeout') else 'network'
        return {**info, 'state': 'partial' if rows else state, 'http': feed.get('httpStatus')}
    if not rows:
        return {**info, 'state': 'invalid'}
    if not day:
        return {**info, 'state': 'calendar'}
    clock = now.strftime('%H:%M')
    close = day != now.date().isoformat() or clock >= '15:00'
    lunch = '11:30' <= clock < '13:00'
    def usable(stamp):
        if stamp.date().isoformat() != day or stamp > now:
            return False
        label = stamp.strftime('%H:%M')
        if close:
            return label >= '14:57'
        if lunch:
            return '11:29' <= label < '13:00'
        return label >= ('09:30' if clock < '11:30' else '13:00') and (now-stamp).total_seconds() <= 15
    matched = sum(map(usable, times))
    state = 'close' if close else 'break' if lunch else 'available'
    return {**info, 'matched': matched, 'state': state if matched == len(codes) else 'partial' if matched else 'stale'}


def probe(provider, kind, codes, day, dates, now):
    if not codes:
        return {'state': 'unconfigured'}
    if kind == 'quote':
        feed = fetch_provider(provider, codes)
        if feed.get('httpStatus') in (403, 429):
            return {'state': 'limited', 'http': feed['httpStatus'],
                    'blocked_until': time.time() + max(300, feed.get('retryAfterSec', 0))}
        summary = quote_summary(feed, codes, day, now())
        # A connection may be closed without an HTTP response. Honor the
        # adapter's hold without reporting a fabricated 403/429 status.
        if feed.get('retryAfterSec', 0) > 0:
            summary['blocked_until'] = time.time() + feed['retryAfterSec']
        return summary
    code = codes[0]
    with requests.Session() as session:
        if kind == 'daily':
            if not day:
                return {'state': 'calendar'}
            sample = [d for d in dates if d <= day][-10:]
            start = sample[0]
            frame = fetch_source(provider, code, code, start, day, 6, session)
            frame = validate_history(frame, code, start, day, dates, 1)
            return {'state': 'available' if len(frame) == len(sample) else 'partial',
                    'latest': day, 'count': len(frame), 'total': len(sample)}
        url, params, parser = minute_endpoint(provider, code)
        response = session.get(url, params=params, timeout=(3, 6))
        response.raise_for_status()
        received = now()
        data = parser(response, received)
        latest = data['source_time']
        clock = received.strftime('%H:%M')
        cutoff = '14:57' if day != received.date().isoformat() or clock >= '15:00' else (
            '11:29' if '11:30' <= clock < '13:00' else None)
        current = latest[:10] == day and (latest[11:16] >= cutoff if cutoff else data['age_seconds'] <= 180)
        audit = audit_series(data, received.isoformat(), 'source-check')
        return {'state': 'calendar' if not day else 'sample' if current else 'stale',
                'latest': latest, 'count': data['count'], 'possible_gaps': audit['possible_missing_labels']}


def check(provider, kind, codes, day, dates, now, blocked_until):
    started = time.monotonic()
    try:
        if blocked_until > time.time():
            result = {'state': 'cooldown', 'blocked_until': blocked_until}
        else:
            result = probe(provider, kind, codes, day, dates, now)
    except DailySourceLag as e:
        result = {'state': 'lagging', 'latest': e.latest_date, 'target': e.target_date}
    except requests.HTTPError as e:
        response = e.response
        status = response.status_code if response is not None else None
        result = {'state': 'network', 'http': status}
        if status in (403, 429):
            seconds = retry_after_seconds(response.headers.get('Retry-After'), now())
            result.update(state='limited', blocked_until=time.time() + max(300, seconds))
    except (requests.Timeout, subprocess.TimeoutExpired):
        result = {'state': 'timeout'}
    except requests.exceptions.ProxyError:
        result = {'state': 'proxy'}
    except ModuleNotFoundError:
        result = {'state': 'dependency'}
    except (requests.ConnectionError, OSError):
        result = {'state': 'network'}
    except (ValueError, TypeError, KeyError, IndexError, AttributeError):
        result = {'state': 'invalid'}
    except Exception:
        result = {'state': 'error'}
    return {**result, 'ms': round((time.monotonic() - started) * 1000)}


def run(root=ROOT, now=lambda: datetime.now(CHINA)):
    runtime = Path(root) / 'outputs/live-market-data'
    config = Path(root) / 'platform/quant-factor-platform/config'
    out = runtime / 'source-check'
    with refresh_lock(out):
        previous = cached_object(out/'latest.json') or {}
        if (previous.get('schema') != 'collection.source-check.v1'
                or not isinstance(previous.get('providers'), dict)
                or not isinstance(previous.get('retry_at'), (int, float))):
            previous = {}
        if previous and time.time() < previous['retry_at']:
            return previous
        library = read_json(config/'stock-library.json')
        stocks = sorted(library['stocks'], key=lambda s: (int(s.get('priority', 1)), s['code']))
        codes = {kind: [s['code'] for s in stocks if s[kind]][:100 if kind == 'quote' else 1] for kind in CHANNELS}
        # The standby endpoint is single-symbol. Stay within the selected
        # quote pool and the same ordinary-share scope as the paper desk.
        standby_codes = [code for code in codes['quote'] if re.fullmatch(r'(?:00|30|60)[0-9]{4}', code)][:1]
        started = now()
        dates = calendar_dates(runtime, started)
        cutoff = read_json(config/'market-data.json')['completed_bar_after']
        daily = active_date(dates, started, cutoff)
        market = active_date(dates, started, '09:30')
        trial = runtime/'intraday-trial'
        health = {'daily': cached_object(runtime/'source-health.json'),
                  'quote': cached_object(trial/'quote-lane/provider-health.json'),
                  'minute': cached_object(trial/'provider-health.json')}
        def provider_checks(provider):
            checks = {}
            next_request = 0
            for kind, sources in CHANNELS.items():
                if provider not in sources:
                    continue
                standby = provider == 'eastmoney' and kind == 'quote'
                selected = standby_codes if standby else codes[kind]
                scope = {'role': 'standby', 'code': next(iter(selected), None)} if standby else {}
                key = provider if kind == 'daily' else provider + '.' + kind
                try:
                    last = previous.get('providers', {}).get(provider, {}).get(kind, {})
                    until = max(float(health[kind].get(key, {}).get('blocked_until', 0)),
                                float(last.get('blocked_until', 0)))
                except (ValueError, TypeError, AttributeError):
                    checks[kind] = {**scope, 'state': 'health_unknown'}
                    continue
                if selected and until <= time.time():
                    wait = next_request - time.monotonic()
                    if wait > 0:
                        time.sleep(wait)
                    next_request = time.monotonic() + .6
                target = daily if kind == 'daily' else market
                item = check(provider, kind, selected, target, dates, now, until)
                # Keep one timestamp for intermittent outages, never re-use a previous
                # success as today's sample or across a pool/target date change.
                same_scope = (previous.get('library_version') == library['version']
                              and previous.get('daily_date' if kind == 'daily' else 'market_date') == target)
                if same_scope and item['state'] in ('network', 'timeout', 'proxy', 'limited', 'cooldown', 'error'):
                    seen = (previous.get('finished_at') if last.get('state') in ('available', 'sample', 'close', 'break')
                            else last.get('previous_success_at'))
                    if seen:
                        item['previous_success_at'] = seen
                checks[kind] = {**scope, **item}
            return provider, checks
        with ThreadPoolExecutor(max_workers=3) as pool:
            providers = dict(pool.map(provider_checks, SourceManager.sources))
        result = {'schema': 'collection.source-check.v1', 'started_at': started.isoformat(),
                  'finished_at': now().isoformat(), 'retry_at': time.time() + 60, 'library_version': library['version'],
                  'daily_date': daily, 'market_date': market, 'daily_cutoff': cutoff, 'providers': providers,
                  'daily_code': next(iter(codes['daily']), None), 'minute_code': next(iter(codes['minute']), None),
                  'quote_count': len(codes['quote'])}
        atomic_json(out/'latest.json', result)
        return result


if __name__ == '__main__':
    print(json.dumps(run(), ensure_ascii=True, allow_nan=False))
