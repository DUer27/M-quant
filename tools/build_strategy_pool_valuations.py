"""将真实历史股本、原价及成交量绑定为逐日估值输入；保留原始版本与可见日期。"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import sqlite3
from collections import defaultdict
from pathlib import Path

from strategy_pool_history import ROOT, DATA, read, sha256, symbol_aliases


def build(output=DATA):
    batches = read(output / 'financial-equity-batches.json')
    aliases = symbol_aliases()
    canonical = lambda code: aliases.get(code, code)
    equity, sources = defaultdict(list), []
    directories = sorted((output / 'raw/financials/equity/2021-01-01_2025-12-31').glob('batch-*/manifest.json'))
    if len(directories) != len(batches['batches']):
        raise ValueError('历史股本补采批次尚未全部完成')
    for file in directories:
        manifest = read(file)
        for item in manifest['sources']:
            path = output / item['file']
            if sha256(path) != item['sha256']:
                raise ValueError('历史股本原始文件SHA不符')
            with gzip.open(path, 'rt', encoding='utf-8') as stream:
                payload = json.load(stream)
            rows = payload['response']['result']['data']
            if len(rows) != item['rows']:
                raise ValueError('历史股本分页记录数不匹配')
            for row in rows:
                code = canonical(row['SECURITY_CODE'])
                effective = row['END_DATE'][:10]
                published = str(row.get('NOTICE_DATE') or effective)[:10]
                equity[code].append({'effective': effective, 'available': max(effective, published), 'published': published,
                                     'total': row.get('TOTAL_SHARES'), 'floatingA': row.get('LISTED_A_SHARES'), 'source': item['file'],
                                     'rowSha256': hashlib.sha256(json.dumps(row, sort_keys=True, ensure_ascii=False).encode()).hexdigest()})
            sources.append(item)
    histories = {code: sorted(rows, key=lambda row: (row['available'], row['effective'], row['published'])) for code, rows in equity.items()}
    securities = sorted({canonical(code) for code in batches['securities']})
    missing_codes = sorted(set(securities) - set(histories))
    if missing_codes:
        raise ValueError('历史股本来源缺少目标证券：' + ','.join(missing_codes))
    annual = read(ROOT / 'outputs/long-backtest/latest-snapshot.json')
    source = ROOT / 'outputs/long-backtest/snapshots' / annual['snapshotId'] / 'data.sqlite'
    folder = output / 'valuations'
    folder.mkdir(parents=True, exist_ok=True)
    temporary = folder / 'data.sqlite.tmp'
    if temporary.exists():
        temporary.unlink()
    destination = sqlite3.connect(temporary)
    destination.executescript('CREATE TABLE valuations(date TEXT,code TEXT,turnover_ratio REAL,market_cap REAL,total_shares REAL,float_a_shares REAL,equity_effective_date TEXT,equity_available_date TEXT,equity_source TEXT,equity_row_sha256 TEXT,PRIMARY KEY(date,code)); CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);')
    insert = destination.cursor()
    pointers, states, counts, errors = defaultdict(int), {}, defaultdict(int), []
    placeholders = ','.join('?' for _ in securities)
    with sqlite3.connect(source.as_uri() + '?mode=ro', uri=True) as connection:
        for day, code, text in connection.execute(f"SELECT date,code,payload FROM bars WHERE date BETWEEN '2022-12-30' AND '2025-12-31' AND code IN ({placeholders}) ORDER BY date,code", securities):
            history = histories[code]
            pointer = pointers[code]
            state = states.get(code)
            while pointer < len(history) and history[pointer]['available'] <= day:
                event = history[pointer]
                if state is None or event['effective'] >= state['effective']:
                    state = event
                pointer += 1
            pointers[code], states[code] = pointer, state
            raw = json.loads(text)
            if not state or not all(isinstance(state[key], (float, int)) and math.isfinite(state[key]) and state[key] > 0 for key in ['total', 'floatingA']):
                errors.append({'date': day, 'code': code, 'reason': 'missing_disclosed_effective_share_capital'})
                continue
            if state['floatingA'] > state['total'] * 1.0000001:
                raise ValueError(code + '历史流通A股数量超过总股本')
            if not all(isinstance(raw.get(key), (int, float)) and math.isfinite(raw[key]) for key in ['volume', 'close']):
                raise ValueError(code + '原价或成交股数缺失')
            turnover = raw['volume'] / state['floatingA'] * 100
            market_cap = raw['close'] * state['total'] / 100000000
            insert.execute('INSERT INTO valuations VALUES (?,?,?,?,?,?,?,?,?,?)', (day, code, turnover, market_cap, state['total'], state['floatingA'], state['effective'], state['available'], state['source'], state['rowSha256']))
            counts[day] += 1
    required_gaps = []
    for index in ['000300', '000905']:
        membership = read(output / 'memberships' / (index + '.json'))
        for day, codes in membership['memberships'].items():
            for code in codes:
                code = canonical(code)
                if not destination.execute('SELECT 1 FROM valuations WHERE date=? AND code=?', (day, code)).fetchone():
                    required_gaps.append({'index': index, 'date': day, 'code': code})
    metadata = {'schema': 'mquant-share-backed-valuations.v1', 'sourceDatabase': {'file': source.relative_to(ROOT).as_posix(), 'sha256': annual['snapshotId']},
                'shareSource': 'Eastmoney RPT_F10_EH_EQUITY original event records, both effective and disclosure dates respected',
                'formulas': {'turnover_ratio': 'volume in shares / historically listed floating A shares * 100 (percent)', 'market_cap': 'unadjusted close * historically disclosed total shares / 1e8 (CNY 100 million)'},
                'shareSources': sources, 'dailyRows': sum(counts.values()), 'calendarDates': len(counts), 'requiredMemberGaps': required_gaps,
                'nonMemberMissingStateRows': len(errors), 'joinquantVendorEqualityClaimed': False, 'backtestExecuted': False}
    destination.execute('INSERT INTO meta VALUES (?,?)', ('manifest', json.dumps(metadata, ensure_ascii=False, separators=(',', ':'))))
    destination.commit()
    check = destination.execute('PRAGMA integrity_check').fetchone()[0]
    destination.close()
    if check != 'ok':
        raise ValueError('估值数据库完整性检查失败')
    file = folder / 'data.sqlite'
    temporary.replace(file)
    result = {'schema': metadata['schema'], 'file': file.relative_to(output).as_posix(), 'sha256': sha256(file), 'dailyRows': metadata['dailyRows'], 'requiredMemberGaps': required_gaps,
              'status': 'ready' if not required_gaps else 'incomplete', 'backtestExecuted': False}
    (folder / 'manifest.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    return {**result, 'requiredMemberGaps': len(required_gaps)}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=DATA)
    args = parser.parse_args()
    result = build(args.output)
    print(json.dumps(result, ensure_ascii=False), flush=True)
    raise SystemExit(0 if not result['requiredMemberGaps'] else 1)
