"""只读共用底库，按原公式准备六个三年日线输入；不执行账户回测。"""
from __future__ import annotations

import json
import sqlite3

from strategy_pool_history import ROOT, DATA, load_market, read, sha256
from prepare_ohlcv_pool_backtests import atomic
from ohlcv_strategy_factors import build_snapshots


def main():
    valuation_path = DATA / 'valuations/data.sqlite'
    valuation = read(DATA / 'valuations/manifest.json')
    if valuation['status'] != 'ready' or valuation['requiredMemberGaps'] or sha256(valuation_path) != valuation['sha256']:
        raise ValueError('股本估值输入未通过完整性和指纹检查')
    core = load_market('000300')
    print(json.dumps({'phase': 'market_loaded', 'stocks': len(core['stocks'])}), flush=True)
    connection = sqlite3.connect(valuation_path.as_uri() + '?mode=ro', uri=True)
    source_paths = {}
    try:
        for code, stock in core['stocks'].items():
            turns = dict(connection.execute('SELECT date,turnover_ratio FROM valuations WHERE code=?', (code,)))
            rows = [{'date': row['date'], 'code': stock['security'], 'close': row['close'],
                     'turn': turns.get(row['date'], ''), 'isST': row['isST'], 'tradestatus': row['tradestatus']}
                    for row in stock['bars'] if '2023-01-01' <= row['date'] <= '2025-12-31']
            path = DATA / 'derived/turnover/2023-2025' / (stock['security'] + '.json')
            atomic(path, {'schema': 'mquant-equity-derived-turnover.v1', 'rows': rows,
                          'sourceDatabase': core['sourceDatabase'], 'sourceValuations': valuation})
            source_paths[stock['security']] = path
    finally:
        connection.close()
    source = DATA / 'derived/ohlcv-provenance.json'
    atomic(source, {'sourceDatabase': core['sourceDatabase'], 'sourceMembership': core['sourceMembership'],
                    'sourceValuations': valuation, 'benchmark': {'file': 'outputs/strategy-pool-data/benchmarks/000300.XSHG.json',
                    'sha256': sha256(DATA / 'benchmarks/000300.XSHG.json')}, 'backtestExecuted': False})
    provenance = {
        'membershipSource': '中证官方调入调出公告逐日重建，保留历史证券代码与稳定身份映射',
        'benchmarkSource': 'Tencent sh000300真实指数日线，分年采集并逐日核对',
        'sourcePolicy': '复用原六组合公式；年度真实原价、历史状态和公司行动；中证官方历史成分；东方财富历史总股本和上市流通A股按max(公告日,变更日)可见，结合原价成交股数计算换手率。换手率不宣称与聚宽供应商逐值一致。保留全部成员及排除原因，不读取未来收益。18:30为重建可见时点。未执行账户回测。',
    }
    snapshots = build_snapshots(core, source, source_paths, '2023-01-01', '2025-12-31', provenance)
    emitted = []
    for snapshot in snapshots:
        directory = ROOT / 'outputs/pool-backtest/inputs' / snapshot['strategyId']
        temporary = directory / 'three-year-input.tmp'
        directory.mkdir(parents=True, exist_ok=True)
        # 流式序列化，避免六个大快照同时复制成字节串。
        with temporary.open('w', encoding='utf-8') as stream:
            json.dump(snapshot, stream, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
        identifier = sha256(temporary)
        temporary.replace(directory / (identifier + '.json'))
        manifest = {'strategyId': snapshot['strategyId'], 'snapshotId': identifier, 'period': snapshot['period'],
                    'stocks': len(snapshot['stocks']), 'factorDates': len(snapshot['factorSnapshots']), 'createdAt': snapshot['createdAt']}
        atomic(directory / 'latest.json', manifest)
        emitted.append(manifest)
        print(json.dumps({'phase': 'input_written', **manifest}), flush=True)
    atomic(DATA / 'ohlcv-inputs-manifest.json', {'inputs': emitted, 'backtestExecuted': False, 'requiresRuntimeInputValidation': True})


if __name__ == '__main__':
    main()
