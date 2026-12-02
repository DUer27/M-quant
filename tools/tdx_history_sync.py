"""Bounded daily-only TQ history download; separate unadjusted cache, no trading RPCs."""
import argparse
import csv
import io
import time
import uuid
from datetime import datetime
from pathlib import Path

import requests
from market_data_refresh import ROOT, atomic_json, read_json, refresh_lock
from tq_local_probe import URL, CHINA, TqError, full_code, unpack_response, records, bars_record


def validate_snapshot(snapshot):
    stocks = snapshot.get('stocks')
    if not isinstance(stocks, list) or not 1 <= len(stocks) <= 50:
        raise TqError('日线同步限定1—50只股票')
    codes = [s.get('code') for s in stocks if isinstance(s, dict)]
    if len(codes) != len(stocks) or len(set(codes)) != len(codes) or any(not isinstance(c, str) or len(c) != 6 or not c.isdigit() or c[:2] not in ['00', '30', '60'] for c in codes):
        raise TqError('日线同步代码无效或重复')
    for key, value, high in [('count', snapshot.get('count', 250), 1000), ('batch_size', snapshot.get('batch_size', 5), 5), ('deadline_seconds', snapshot.get('deadline_seconds', 300), 300), ('request_timeout_seconds', snapshot.get('request_timeout_seconds', 40), 40)]:
        if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= high:
            raise TqError(key + '预算无效')
    if not isinstance(snapshot.get('pool_version'), int) or isinstance(snapshot.get('pool_version'), bool) or snapshot['pool_version'] < 1:
        raise TqError('股票库版本无效')
    return stocks


def merge_history(previous, incoming):
    if not previous:
        return incoming, {'added': len(incoming['rows']), 'revised': 0, 'unchanged': 0}
    if previous.get('code') != incoming['code'] or previous.get('source') != 'tdx.local.daily' or previous.get('adjust') != 'none':
        raise TqError('旧通达信历史的代码或口径不符，拒绝覆盖')
    if previous.get('as_of', '') > incoming['as_of']:
        raise TqError('本轮返回比已存数据更旧，保留旧历史')
    old_rows = previous.get('rows')
    if not isinstance(old_rows, list) or not old_rows or previous.get('count') != len(old_rows):
        raise TqError('旧历史结构无效，拒绝覆盖')
    # Revalidate persisted history using the same source-field validator before merging.
    raw = {'ErrorId': '0', 'Date': [], 'Time': [], 'Open': [], 'High': [], 'Low': [], 'Close': [], 'Volume': [], 'Amount': []}
    for row in old_rows:
        raw['Date'].append(row['date'].replace('-', '')); raw['Time'].append('0')
        for key in ['Open', 'High', 'Low', 'Close']: raw[key].append(row[key.lower()])
        raw['Volume'].append(row['volume_shares']); raw['Amount'].append(row['amount_yuan'] / 10000)
    validated = bars_record(raw, incoming, '1d', incoming['received_at'], max(1, len(old_rows)))
    old = {r['date']: r for r in validated['rows']}
    changes = {'added': 0, 'revised': 0, 'unchanged': 0}
    for row in incoming['rows']:
        prior = old.get(row['date'])
        # Compare numeric fields with tolerance to roundtrip representation, not rounding market data.
        same = prior is not None and all(abs(prior[k] - row[k]) <= max(1e-8, abs(row[k]) * 1e-12) for k in ['open','high','low','close','volume_shares','amount_yuan'])
        changes['added' if prior is None else 'unchanged' if same else 'revised'] += 1
        old[row['date']] = row
    result = {**incoming, 'rows': [old[k] for k in sorted(old)]}
    result['count'] = len(result['rows'])
    return result, changes


def date_review(series, reference_path):
    """Cross-check dates only; never import another provider's prices or assume suspension."""
    rows = series['rows']; dates = {r['date'] for r in rows}
    result = {'basis': 'existing_daily_cache_dates_only', 'missing_reference_dates': [], 'extra_dates': [], 'verified_calendar': False}
    if not reference_path.exists():
        return {**result, 'state': 'reference_missing'}
    with reference_path.open(encoding='utf-8-sig', newline='') as f:
        reference = {r['date'] for r in csv.DictReader(f) if rows[0]['date'] <= r.get('date', '') <= rows[-1]['date']}
    if not reference:
        return {**result, 'state': 'reference_missing'}
    return {**result, 'state': 'differences' if dates != reference else 'dates_match', 'missing_reference_dates': sorted(reference - dates), 'extra_dates': sorted(dates - reference)}


def collect_history(snapshot, runtime, reference_root=None, session_factory=requests.Session, clock=lambda: datetime.now(CHINA), timer=time.monotonic):
    stocks = validate_snapshot(snapshot)
    runtime = Path(runtime); count = snapshot.get('count', 250); batch_size = snapshot.get('batch_size', 5)
    with refresh_lock(runtime), session_factory() as session:
        session.trust_env = False; started = timer()
        report = {'schema': 'tdx-history.v1', 'request_id': snapshot.get('request_id'), 'run_id': uuid.uuid4().hex, 'pool_version': snapshot['pool_version'], 'stocks': stocks,
                  'source': 'tdx.local.daily', 'adjust': 'none', 'started_at': clock().isoformat(), 'state': 'running', 'requested_count': count,
                  'results': [], 'attempts': [], 'automatic_enabled': False, 'strategy_eligible': False}
        run_path = runtime / 'runs' / (report['run_id'] + '.json')
        def persist():
            report['coverage'] = {'total': len(stocks), 'processed': len(report['results']), 'ready': sum(r['state'] == 'synced' for r in report['results']),
                                  'failed': sum(r['state'] == 'failed' for r in report['results']), 'limited': sum(r['state'] == 'limited' for r in report['results'])}
            atomic_json(run_path, report); atomic_json(runtime / 'latest.json', report)
        def rpc(method, params):
            # No arbitrary method or period can be supplied by a caller.
            if method not in {'refresh_kline', 'get_market_data'} or params.get('period') != '1d':
                raise TqError('只允许日线下载与日线读取')
            remaining = snapshot.get('deadline_seconds', 300) - (timer() - started)
            if remaining <= 0: raise TimeoutError('日线同步总预算已耗尽')
            item = {'method': method, 'codes': params['stock_list'], 'started_at': clock().isoformat()}; report['attempts'].append(item)
            tick = timer(); request_id = len(report['attempts'])
            try:
                r = session.post(URL, json={'id': request_id, 'method': method, 'params': params}, timeout=(min(2, remaining), min(snapshot.get('request_timeout_seconds', 40), remaining)))
                r.raise_for_status(); raw = r.json(); item['raw'] = raw
                result = unpack_response(raw, request_id); item['ok'] = True; item['received_at'] = clock().isoformat()
                return result, item['received_at']
            except Exception as e:
                item.update(ok=False, reason=str(e)[:240]); raise
            finally:
                item['elapsed_seconds'] = round(timer() - tick, 3); persist()
        persist()
        for offset in range(0, len(stocks), batch_size):
            batch = stocks[offset:offset + batch_size]; codes = [full_code(s['code']) for s in batch]
            try:
                rpc('refresh_kline', {'stock_list': codes, 'period': '1d'})
                result, received = rpc('get_market_data', {'stock_list': codes, 'field_list': ['Open','High','Low','Close','Volume','Amount'],
                                                          'period': '1d', 'count': count, 'dividend_type': 'none', 'fill_data': False,
                                                          'stock_page_size': 5, 'stock_page_index': 0})
                values = records(result)
                for stock, full in zip(batch, codes):
                    try:
                        incoming = bars_record(values.get(full), stock, '1d', received, count, result.get('KlineTotal', {}).get(full))
                        path = runtime / 'cache' / (stock['code'] + '.json')
                        prior = read_json(path) if path.exists() else None
                        if prior and incoming['count'] < min(count, prior.get('last_returned_count', prior['count'])):
                            raise TqError('本次历史条数缩短，旧缓存保留，待核查')
                        merged, changes = merge_history(prior, incoming)
                        merged.update(schema='tdx-daily-cache.v1', pool_version=snapshot['pool_version'], run_id=report['run_id'], last_returned_count=incoming['count'],
                                      revisions=changes, date_review=date_review(merged, Path(reference_root) / (stock['code'] + '.csv')) if reference_root else {'state': 'not_checked'},
                                      history_complete=False)
                        # Each successful result is a complete atomic snapshot; failures never replace a prior cache.
                        atomic_json(path, merged)
                        report['results'].append({'code': stock['code'], 'name': stock['name'], 'state': 'synced' if incoming['count'] == count else 'limited',
                                                  'count': merged['count'], 'returned_count': incoming['count'], 'first_date': merged['rows'][0]['date'], 'as_of': merged['as_of'],
                                                  'received_at': received, 'changes': changes, 'date_review': merged['date_review'], 'reason': None if incoming['count'] == count else '历史返回不足目标条数；不代表完整历史'})
                    except Exception as e:
                        report['results'].append({'code': stock['code'], 'name': stock['name'], 'state': 'failed', 'reason': str(e)[:240], 'cache_preserved': True})
                    persist()
            except Exception as e:
                report['results'].extend({'code': s['code'], 'name': s['name'], 'state': 'failed', 'reason': str(e)[:240], 'cache_preserved': True} for s in batch)
                persist()
                # A timed-out refresh can still be running in the client. Do not pile more downloads onto it.
                if isinstance(e, (TimeoutError, requests.Timeout, requests.ConnectionError)):
                    report['results'].extend({'code': s['code'], 'name': s['name'], 'state': 'failed', 'reason': '前批网络/超时失败，本轮停止扩大发送；待重试', 'cache_preserved': True} for s in stocks[offset + len(batch):])
                    break
        persist()
        report['state'] = 'synced' if report['coverage']['ready'] == len(stocks) else 'partial' if any(r['state'] != 'failed' for r in report['results']) else 'failed'
        report['finished_at'] = clock().isoformat(); report['elapsed_seconds'] = round(timer() - started, 3)
        report['note'] = '通达信日线独立同步；实际返回数量不代表全历史完整，日期交叉检查不等于交易日历核验。未启用自动采集或交易。'
        persist(); return report


def main():
    p = argparse.ArgumentParser(); p.add_argument('--snapshot', required=True); p.add_argument('--runtime', default=str(ROOT / 'outputs/live-market-data/tdx-history'))
    args = p.parse_args()
    result = collect_history(read_json(args.snapshot), Path(args.runtime), ROOT / 'outputs/live-market-data/cache')
    print({k: result[k] for k in ['state','coverage','elapsed_seconds']})


if __name__ == '__main__': main()
