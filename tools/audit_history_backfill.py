"""Verify completed history receipts against real files without modifying market data."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from pathlib import Path

from history_backfill import atomic, load, timestamp, nontrading_evidence


def audit(root, allow_verifying=False):
    root = Path(root).resolve()
    base = Path(os.environ.get('M_QUANT_MARKET_DATA_DIR') or root / 'outputs/live-market-data')
    runtime, archive = base / 'history-backfill', base / 'history-archive'
    state = load(runtime / 'status.json', {})
    universe = load(runtime / 'universe.json', {})
    if not state.get('run_id') or not universe.get('stocks'):
        raise ValueError('没有可核验的补采任务或证券主表')
    accepted_states = ['finished', 'partial', *(['verifying'] if allow_verifying else [])]
    if state.get('state') not in accepted_states:
        raise ValueError('补采尚未结束，不能发布最终核验清单')
    rows, files, successful, failed, integrity, boundaries, quarantine, nontrading = [], [], [], [], [], [], [], []
    calendar = load(runtime / 'calendar.json', {}).get('dates', [])
    years = {str(year): {'rows': 0, 'codes': set()} for year in range(2009, 2027)}
    for stock in universe['stocks']:
        code = stock['code']
        receipt = load(runtime / 'receipts' / (code + '.json'), {})
        if receipt.get('state') == 'nontrading':
            relative = f'status/baostock/{code}.json'
            evidence = nontrading_evidence(archive / relative, stock, state['actual_end'], calendar)
            if evidence and receipt.get('relative_file') == relative and evidence['sha256'] == receipt.get('sha256'):
                nontrading.append({'code': code, 'name': stock['name'], 'file': relative, **evidence})
            else:
                integrity.append({'code': code, 'reason': '停牌状态证据与收据或日历不一致'})
            continue
        if receipt.get('state') != 'downloaded':
            failed.append({'code': code, 'name': stock['name'], 'errors': receipt.get('errors', [{'reason': '未取得已完成收据'}])})
            continue
        candidates = [receipt, *receipt.get('supplements', [])]
        if receipt.get('quarantined_rows'):
            quarantine.append({'code': code, 'name': stock['name'], 'rows': receipt['quarantined_rows'], 'note': '异常来源记录隔离保存，不计入行情，不按停牌行情填充。'})
        valid = []
        for item in candidates:
            relative = item.get('relative_file', '')
            if relative not in [f'daily/sina-none/{code}.csv', f'daily/tencent-none/{code}.csv']:
                integrity.append({'code': code, 'reason': '收据档案路径不在固定来源目录'}); continue
            path = archive / relative
            try:
                with path.open('rb') as stream:
                    digest = hashlib.file_digest(stream, 'sha256').hexdigest()
                if digest != item.get('sha256'):
                    raise ValueError('文件指纹与补采收据不一致')
                if sum(item.get('years', {}).values()) != item.get('rows'):
                    raise ValueError('年度计数与收据总行数不一致')
                if receipt.get('actual_end') != state.get('actual_end'):
                    raise ValueError('收据与当前任务截止日不一致')
                valid.append(item)
                files.append({'code': code, 'file': relative, 'sha256': digest, 'rows': item['rows'], 'source': item['source'], 'volume_unit': item['volume_unit']})
                for year, count in item['years'].items():
                    if year in years:
                        years[year]['rows'] += count; years[year]['codes'].add(code)
            except (OSError, ValueError, KeyError) as error:
                integrity.append({'code': code, 'file': relative, 'reason': str(error)})
        if valid:
            successful.append(code)
        first = min((r['first_date'] for r in valid), default=None)
        last = max((r['last_date'] for r in valid), default=None)
        row = {'code': code, 'name': stock['name'], 'exchange': stock['exchange'], 'listed_date': stock.get('listed_date'),
               'delisted_date': stock.get('delisted_date'), 'first_date': first, 'last_date': last,
               'rows': sum(r['rows'] for r in valid), 'start_matches': receipt.get('coverage_start_matches', receipt.get('start_matches')),
               'end_matches': receipt.get('coverage_end_matches', receipt.get('end_matches')), 'backtest_eligible': False}
        rows.append(row)
        if row['start_matches'] is False or row['end_matches'] is False:
            boundaries.append({**row, 'expected_first': receipt.get('expected_first'), 'edge_review': receipt.get('edge_review'),
                               'note': '需核对历史停牌/退市与来源深度，不把日期差异直接判为漏采或停牌。'})
    latest = load(runtime / 'status.json', {})
    if latest.get('run_id') != state['run_id'] or latest.get('state') not in accepted_states:
        raise ValueError('核验期间任务版本变化，未发布最终清单')
    year_rows = [{'year': int(year), 'rows': data['rows'], 'stocks': len(data['codes']), 'complete': False} for year, data in years.items()]
    summary = {'schema': 'history-backfill-verification.v1', 'run_id': state['run_id'], 'checked_at': timestamp(), 'actual_end': state['actual_end'],
               'target_stocks': len(universe['stocks']), 'stocks_with_verified_files': len(successful), 'verified_files': len(files),
               'rows': sum(file['rows'] for file in files), 'failed_stocks': len(failed), 'integrity_errors': len(integrity), 'boundary_pending': len(boundaries),
               'nontrading_stocks': len(nontrading), 'status_records': sum(item['status_records'] for item in nontrading), 'excluded_instruments': sum('type' in item.get('exclusion', {}) for item in universe.get('excluded_stocks', [])),
               'quarantined_rows': sum(item['rows'] for item in quarantine), 'all_years_observed': all(year['rows'] > 0 for year in year_rows), 'years': year_rows, 'backtest_eligible': False,
               'note': '已逐文件核对SHA-256和收据计数。存在真实年份记录不等于全市场逐日完整；复权、公司行动、历史状态和分钟历史仍须核验。'}
    report = {**summary, 'source_notes': universe.get('sources', []), 'failed': failed, 'integrity_issues': integrity, 'boundary_issues': boundaries, 'quarantine': quarantine, 'nontrading': nontrading, 'excluded': universe.get('excluded_stocks', []), 'stocks': rows, 'files': files}
    atomic(runtime / 'coverage-report.json', report)
    atomic(runtime / 'coverage-summary.json', summary)
    return summary


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    parser = argparse.ArgumentParser(description=__doc__); parser.add_argument('--root', required=True)
    args = parser.parse_args()
    print(json.dumps(audit(args.root), ensure_ascii=False))
