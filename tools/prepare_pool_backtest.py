"""从已经落盘的真实资料准备策略池独立输入，不改年度采集任务或原快照。

默认准备2025Q4的中证500v0/v1：JoinQuant原始因子切片 + 已核对的全A
标准行情/状态/公司行动。未来收益列在冻结前删除，执行只读当前因子。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import urllib.request
from lcr_input_contract import inspect_lcr_inputs, load_original_scores
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PREFIX = 'csi500_low_crowding_reversal_index_enhancement_'
VARIANT = 'pool_original_rules_account_v1'


def read(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def fingerprint(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return {'file': str(path.relative_to(ROOT)).replace('\\', '/'), 'sha256': digest.hexdigest()}


def index_rows(start, end, base, output, expected_dates=None):
    cache = output / 'source-cache'
    cache.mkdir(parents=True, exist_ok=True)
    by_date, sources = {}, []
    # 单次接口最多640行，三年须分年读取并逐交易日核对，不能按总行数误放行。
    for year in range(int(base[:4]), int(end[:4]) + 1):
        low, high = max(base, f'{year}-01-01'), min(end, f'{year}-12-31')
        target = cache / f'csi500-tencent-{low}-{high}.json'
        url = f'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=sh000905,day,{low},{high},640,'
        if not target.exists():
            request = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
            with urllib.request.urlopen(request, timeout=30) as response:
                payload = response.read(8 * 1024 * 1024)
            data = json.loads(payload)
            if data.get('code') != 0 or not data.get('data', {}).get('sh000905', {}).get('day'):
                raise ValueError('中证500指数原始行情请求失败，不能用同代码个股代替')
            temporary = target.with_suffix('.tmp')
            temporary.write_bytes(payload)
            temporary.replace(target)
        data = read(target)
        for row in data.get('data', {}).get('sh000905', {}).get('day', []):
            if low <= row[0] <= high:
                if row[0] in by_date:
                    raise ValueError('中证500基准日期重复')
                by_date[row[0]] = {'date': row[0], 'close': float(row[2])}
        sources.append(fingerprint(target))
    rows = [by_date[day] for day in sorted(by_date)]
    if not rows or rows[0]['date'] != base or rows[-1]['date'] != end:
        raise ValueError('中证500基准未完整覆盖请求区间及起始基点')
    if expected_dates is not None and sorted(by_date) != list(expected_dates):
        raise ValueError('中证500基准逐日日期与交易日历不一致')
    if any(not 0 < row['close'] < float('inf') for row in rows):
        raise ValueError('中证500基准价格无效')
    return {'id': '000905.XSHG', 'source': 'Tencent sh000905 daily, partitioned by year', 'rows': rows}, sources


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--start', default='2025-10-09')
    parser.add_argument('--end', default='2025-12-31')
    parser.add_argument('--strategies', nargs='+', choices=['v0', 'v1', 'v2', 'v2_1'], default=['v0', 'v1', 'v2', 'v2_1'])
    args = parser.parse_args(argv)
    bundle = ROOT / 'outputs/long-backtest/bundle'
    output = ROOT / 'outputs/pool-backtest'
    input_audit = read(ROOT / 'outputs/long-backtest/pipeline/completion/bundle-input-audit.json')
    if input_audit.get('status') != 'passed':
        raise ValueError('标准行情输入尚未核对通过，不读取未完成的年度数据')
    calendar = [json.loads(line)['date'] for line in (bundle / 'calendar.jsonl').read_text(encoding='utf-8').splitlines()]
    run_dates = [day for day in calendar if args.start <= day <= args.end]
    if not run_dates:
        raise ValueError('请求区间没有真实交易日')
    first, last = calendar.index(run_dates[0]), calendar.index(run_dates[-1])
    if first < 1 or last < first:
        raise ValueError('缺少起始基点或日期顺序无效')
    base = calendar[first - 1]
    calendar = calendar[max(0, first - 260):last + 1]
    history_start = calendar[0]
    check = inspect_lcr_inputs(args.start, args.end, calendar=calendar, versions=args.strategies)
    if not check['ready']:
        raise ValueError(json.dumps(check, ensure_ascii=False))
    scripts = ROOT / 'outputs/sources/joinquant/scripts'
    sys.path.insert(0, str(scripts))
    import pandas as pd
    import optimize_csi500_lcr_candidates as optimizer

    frames, sources = [], [fingerprint(bundle / 'meta.json'), fingerprint(ROOT / 'outputs/long-backtest/pipeline/completion/bundle-input-audit.json')]
    prior_membership = max((day for day in check['observedMembershipDates'] if day <= run_dates[0]), default=None)
    for path in sorted((ROOT / 'outputs/sources/joinquant/inbox/csi500_lcr_slices').glob('*.json')):
        data = read(path)
        rows = [row for row in data.get('factor_rows', []) if args.start <= row['date'] <= args.end or row['date'] == prior_membership]
        if not rows:
            continue
        if data.get('source') != 'joinquant_csi500_low_crowding_reversal_index_enhancement_v0':
            raise ValueError('因子切片来源不符')
        frame = pd.DataFrame(rows)
        frame['code'] = frame['code'].str.split('.').str[0].str.zfill(6)
        frames.append(frame)
        sources.append(fingerprint(path))
    if not frames:
        raise ValueError('请求区间没有原始JoinQuant因子切片')
    table = pd.concat(frames, ignore_index=True)
    if table.duplicated(['date', 'code']).any():
        raise ValueError('因子切片有重复记录，请先核对冲突')
    if any(version in args.strategies for version in ['v0', 'v1']):
        for field in ['money_ma_20', 'money', 'turnover_ratio', 'market_cap_rank_pct', 'jq_lcr_volume_stability']:
            if field not in table or not pd.to_numeric(table[field], errors='coerce').notna().any():
                raise ValueError('缺少原始工程因子输入：' + field)
        table = optimizer.add_engineered_factors(table)
    codes = set(table['code'])
    fixed_codes = []
    if 'v2' in args.strategies:
        symbol_file = ROOT / 'outputs/sources/joinquant/symbols/csi500_lcr_v1_latest_symbols_20260723-001813.csv'
        fixed_codes = pd.read_csv(symbol_file, dtype=str)['code'].str.split('.').str[0].str.zfill(6).tolist()
        codes.update(fixed_codes)
        sources.append(fingerprint(symbol_file))
    stocks = {}
    for line in (bundle / 'securities.jsonl').read_text(encoding='utf-8').splitlines():
        row = json.loads(line)
        if row['code'] in codes:
            stocks[row['code']] = {'name': row['name'], 'security': row['exchange'] + '.' + row['code'], 'exchange': row['exchange'], 'ipoDate': row['ipo_date'], 'outDate': row['out_date'], 'adjustments': [], 'dividends': [], 'bars': []}
    if set(stocks) != codes:
        raise ValueError('原始因子包含标准证券主表以外代码：' + ', '.join(sorted(codes - set(stocks))))
    print(json.dumps({'phase': 'copy_verified_market_inputs', 'stocks': len(stocks), 'start': args.start, 'end': args.end}), flush=True)
    digest = hashlib.sha256()
    low, high = history_start.encode(), args.end.encode()
    with (bundle / 'bars.jsonl').open('rb') as stream:
        for line in stream:
            digest.update(line)
            if not low <= line[9:19] <= high:
                continue
            row = json.loads(line)
            if row['code'] in stocks:
                bar = row['payload']
                stocks[row['code']]['bars'].append(bar)
    sources.extend([{'file': 'outputs/long-backtest/bundle/bars.jsonl', 'sha256': digest.hexdigest()}, fingerprint(bundle / 'securities.jsonl'), fingerprint(bundle / 'calendar.jsonl')])
    for line in (bundle / 'actions.jsonl').read_text(encoding='utf-8').splitlines():
        row = json.loads(line)
        if row['code'] in stocks:
            payload = row['payload']
            stocks[row['code']]['adjustments' if payload['kind'] == 'adjustment' else 'dividends'].append(payload['row'])
    sources.append(fingerprint(bundle / 'actions.jsonl'))
    bars = {code: {row['date']: row for row in stock['bars']} for code, stock in stocks.items()}
    benchmark, benchmark_sources = index_rows(run_dates[0], run_dates[-1], base, output, [base, *run_dates])
    sources.extend(benchmark_sources)
    dynamic_scores = None
    if any(version in args.strategies for version in ['v2', 'v2_1']):
        path = ROOT / 'outputs/position-stress/scripts/position_stress_lab.py'
        original_scores = load_original_scores()
        history_rows = []
        for code, stock in stocks.items():
            adjustments = sorted(stock['adjustments'], key=lambda row: row['dividOperateDate'])
            for bar in stock['bars']:
                factor = 1.0
                for event in adjustments:
                    if event['dividOperateDate'] > bar['date']:
                        break
                    factor = float(event['backAdjustFactor'])
                # 用截至该日已生效的后复权比例重建价格比率，不读取未来因子。
                row = {**bar, 'security': stock['security'], 'name': stock['name'], 'raw_close': bar['close']}
                for key in ['open', 'high', 'low', 'close', 'preclose']:
                    row[key] *= factor
                history_rows.append(row)
        history = pd.DataFrame(history_rows).sort_values(['code', 'date'])
        history['change_pct'] = (history['close'] / history.groupby('code')['close'].shift(1) - 1) * 100
        keys = history.loc[(history['date'] >= args.start) & (history['date'] <= args.end), ['code', 'date']]
        dynamic_scores = original_scores(keys, history)
        sources.append(fingerprint(path))
    execution_stocks = {code: {**stock, 'bars': [bar for bar in stock['bars'] if bar['date'] >= base]} for code, stock in stocks.items()}
    execution_calendar = [date for date in calendar if date >= base]
    emitted = []
    for version in args.strategies:
        dynamic = version in ['v2', 'v2_1']
        fields = (['mean_reversion_score' if version == 'v2' else 'low_crowding_reversal_score'] if dynamic else
                  list(optimizer.CANDIDATE_VARIANTS[0].weights) if version == 'v0' else ['jq_lcr_volume_liquidity_balance', 'jq_lcr_volume_stability', 'jq_lcr_volume_stability_cap_neutral', 'jq_lcr_volume_stability_residual'])
        fields += ['close', 'money', 'money_ma_20']
        snapshots = {}
        original_dates = sorted(table['date'].unique())
        groups = list(dynamic_scores.groupby('date', sort=True)) if dynamic else list(table.groupby('date', sort=True))
        for date, original_part in groups:
            if not args.start <= date <= args.end:
                continue
            if dynamic:
                observed = max((day for day in original_dates if day <= date), default=None)
                if observed is None:
                    raise ValueError('动态池缺少起始日前已知的历史成分')
                members = fixed_codes if version == 'v2' else table.loc[table['date'] == observed, 'code'].tolist()
                part = original_part[original_part['code'].isin(members)].copy()
                if len(part) != len(members):
                    raise ValueError(f'{date} 动态规则缺少成员行情，不允许缩池')
                part['money'] = part['amount']
                part['money_ma_20'] = part['amount_ma20']
                part['close'] = part['raw_close']
                part['market_cap_bucket'] = 'not_used'
                part['market_regime'] = 'not_used'
            else:
                observed = date
                part = original_part
                members = sorted(part['code'])
            if version != 'v2' and len(part) != 500:
                raise ValueError(f'{date} 因子切片未完整覆盖500只历史成分')
            timestamp = date + 'T18:30:00+08:00'
            rows, excluded = [], []
            for _, row in part.iterrows():
                code = row['code']
                bar = bars[code].get(date)
                if not bar or bar.get('isST') not in ['0', '1'] or not isinstance(bar.get('listedSessions'), int):
                    raise ValueError(f'{date} {code} 缺少真实历史交易状态')
                if bar['isST'] == '1' or bar['listedSessions'] < 60:
                    excluded.append({'code': code, 'reason': 'historical_ST' if bar['isST'] == '1' else 'listed_less_than_60_sessions'})
                    continue
                raw_missing = [field for field in ['turnover_ratio', 'market_cap_rank_pct'] if version == 'v1' and not pd.notna(row[field])]
                if raw_missing:
                    excluded.append({'code': code, 'reason': 'source_missing:' + ','.join(raw_missing)})
                    continue
                values = {field: float(row[field]) for field in fields}
                if not all(pd.notna(value) and abs(value) != float('inf') for value in values.values()):
                    excluded.append({'code': code, 'reason': 'source_missing_required_factor'})
                    continue
                rows.append({'code': code, 'dataAsOf': date + 'T15:00:00+08:00', 'availableAt': timestamp, 'values': values, 'marketCapBucket': row['market_cap_bucket'], 'marketRegime': row['market_regime']})
            membership_source = 'JoinQuant get_index_stocks historical slice; original 500-row cross-section'
            if version == 'v2_1':
                membership_source += '; latest observed slice carried only until next observed slice; no future constituents'
            if version == 'v2':
                membership_source = 'fixed latest list dated 2026-07-23; hindsight-selected experimental basket, not historical selection'
            snapshots[date] = {'asOf': timestamp, 'sourceVersion': sources[2]['sha256'], 'membershipSource': membership_source, 'membershipAvailableAt': ('2026-07-23' if version == 'v2' else observed) + 'T18:30:00+08:00', 'members': sorted(members), 'rows': rows, 'excluded': excluded}
        source = ROOT / 'outputs/position-stress/scripts/position_stress_lab.py' if dynamic else scripts / ('m_quant_csi500_low_crowding_reversal_index_enhancement.py' if version == 'v0' else 'build_csi500_lcr_v1_candidate.py')
        implementation_sources = [fingerprint(source), fingerprint(scripts / 'optimize_csi500_lcr_candidates.py')]
        policy = 'JoinQuant原始历史成分及因子切片 + 新浪原价/历史状态/公司行动标准输入 + 腾讯中证500价格指数；历史重建可见时点为当日收盘后18:30，非当日原始发布归档。未来收益标签已删除；只在有完整原始截面的调仓日生成新信号。'
        if dynamic:
            policy = '原OHLCV代理评分及动态止盈止损规则；原价撮合，收盘信号在次交易日开盘执行，期末按市值保留。v2使用2026-07-23固定名单回看2025年，含明确事后选样偏差；v2.1只沿用截至当日最近已观测的历史中证500切片，不使用未来成分，尚不证明切片间每一天成分完整。不是JoinQuant原生因子回测。'
        membership = 'fixed_research_hindsight' if version == 'v2' else 'last_observed_historical_slice' if version == 'v2_1' else 'point_in_time'
        snapshot = {'schema': 'pool-backtest-snapshot.v1', 'strategyId': PREFIX + version, 'variant': VARIANT, 'universe': {'id': 'fixed_research' if version == 'v2' else 'csi500', 'membership': membership}, 'period': {'start': args.start, 'end': args.end}, 'calendar': execution_calendar, 'stocks': execution_stocks, 'benchmark': benchmark, 'factorSnapshots': snapshots, 'sourceFiles': sources + implementation_sources, 'factorWarmupStart': history_start,
                    'sourceScriptSha256': hashlib.sha256(json.dumps(implementation_sources, sort_keys=True).encode()).hexdigest(),
                    'sourcePolicy': policy,
                    'createdAt': datetime.now(timezone.utc).isoformat()}
        payload = json.dumps(snapshot, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode()
        snapshot_id = hashlib.sha256(payload).hexdigest()
        directory = output / 'inputs' / (PREFIX + version)
        directory.mkdir(parents=True, exist_ok=True)
        snapshot_file = directory / (snapshot_id + '.json')
        temporary = snapshot_file.with_suffix('.tmp')
        temporary.write_bytes(payload)
        temporary.replace(snapshot_file)
        manifest = {'strategyId': PREFIX + version, 'snapshotId': snapshot_id, 'period': snapshot['period'], 'stocks': len(stocks), 'factorDates': len(snapshots), 'createdAt': snapshot['createdAt']}
        temporary = directory / 'latest.json.tmp'
        temporary.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding='utf-8')
        temporary.replace(directory / 'latest.json')
        emitted.append(manifest)
    print(json.dumps({'phase': 'completed', 'snapshots': emitted}, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
