"""Reconcile verified non-equity classifications and independently obtained trading-status evidence."""
import argparse
import json
import os
import shutil
import sys
import uuid
from pathlib import Path

from history_backfill import Downloader, NON_EQUITIES, atomic, load, timestamp
from audit_history_backfill import audit


def reconcile(root):
    root = Path(root).resolve()
    base = Path(os.environ.get('M_QUANT_MARKET_DATA_DIR') or root / 'outputs/live-market-data')
    runtime, archive = base / 'history-backfill', base / 'history-archive'
    state = load(runtime / 'status.json', {})
    if state.get('state') not in ['partial', 'finished'] or (runtime / 'worker-lock.json').exists():
        raise ValueError('须等待补采和工作进程退出后再核对分类')
    backup = runtime / 'reconciliations' / uuid.uuid4().hex
    backup.mkdir(parents=True)
    for name in ['status.json', 'universe.json']:
        shutil.copyfile(runtime / name, backup / name)
    universe = load(runtime / 'universe.json')
    removed = [{**stock, 'exclusion': NON_EQUITIES[stock['code']]} for stock in universe['stocks'] if stock['code'] in NON_EQUITIES]
    universe['stocks'] = [stock for stock in universe['stocks'] if stock['code'] not in NON_EQUITIES]
    universe['excluded_stocks'] = universe.get('excluded_stocks', []) + removed
    universe['reconciled_at'] = timestamp()
    downloader = Downloader(root)
    downloader.end = state['actual_end']
    downloader.dates = load(runtime / 'calendar.json')['dates']
    nontrading = []
    for stock in universe['stocks']:
        source = runtime / 'probes' / ('baostock-' + stock['exchange'] + '.' + stock['code'] + '.json')
        if not source.exists():
            continue
        destination = archive / 'status/baostock' / (stock['code'] + '.json')
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, destination)
        receipt_path = runtime / 'receipts' / (stock['code'] + '.json')
        shutil.copyfile(receipt_path, backup / (stock['code'] + '.json'))
        # Refuse network requests here: only already obtained complete status evidence is admissible.
        from history_backfill import nontrading_evidence
        if not nontrading_evidence(destination, stock, downloader.end, downloader.dates):
            raise ValueError(stock['code'] + '状态证据不覆盖完整目标上市区间')
        receipt = downloader.one(stock)
        if receipt['state'] != 'nontrading':
            raise ValueError('状态核对未成功')
        nontrading.append(stock['code'])
    atomic(runtime / 'universe.json', universe)
    report = audit(root)
    state.update(total=report['target_stocks'], processed=report['target_stocks'], downloaded=report['stocks_with_verified_files'],
                 nontrading=report['nontrading_stocks'], failed=report['failed_stocks'], rows=report['rows'],
                 quarantined_rows=report['quarantined_rows'], boundary_pending=report['boundary_pending'],
                 recent_failures=load(runtime / 'coverage-report.json')['failed'][-12:], active=[],
                 state='partial' if report['failed_stocks'] or report['integrity_errors'] else 'finished',
                 finished_at=timestamp(), heartbeat_at=timestamp(),
                 message=f"本轮日线补采与文件核验结束：{report['stocks_with_verified_files']}只取得真实行情，{report['nontrading_stocks']}只目标上市区间由来源逐日标记停牌；来源失败{report['failed_stocks']}只，文件完整性问题{report['integrity_errors']}项。起止边界与历史状态仍需逐项核验。")
    state.setdefault('reconciliations', []).append({'at': timestamp(), 'excluded_non_equities': [stock['code'] for stock in removed], 'nontrading_evidence': nontrading, 'backup': str(backup.relative_to(runtime))})
    atomic(runtime / 'status.json', state)
    atomic(runtime / 'runs' / (state['run_id'] + '.json'), state)
    return report


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    parser = argparse.ArgumentParser(description=__doc__); parser.add_argument('--root', required=True)
    print(json.dumps(reconcile(parser.parse_args().root), ensure_ascii=False))
