"""三条原规则的历史因子。输出仅写入隔离目录，验收和发布由独立的 Node 工具完成。"""
from __future__ import annotations

import argparse
import ast
from collections import Counter, defaultdict
from contextlib import closing
from datetime import date, datetime, timezone
import json
import math
from pathlib import Path
import sqlite3

import numpy as np
import pandas as pd

from financial_indicator_math import INDICATOR_FIELDS
from prepare_ohlcv_pool_backtests import atomic
from strategy_pool_history import ROOT, DATA, load_market, read, sha256, symbol_aliases
import prepare_verified_flow_factors as flows

AUDIT = ROOT / 'outputs/audits/finish16-20261214'
EVIDENCE = AUDIT / 'pit/evidence.json'
START, END = '2023-01-01', '2025-12-31'
QUALITY = 'jq_quality_profit_liquidity_v1'
SCRIPT = flows.SCRIPTS / 'm_quant_jq_quality_profit_liquidity_strategy_backtest.py'
SCRIPT_HASH = '1de8e903a5550e57b8856b0cabd728a06b6a7c156b2252ec0c11c99239224389'
KEY = ['date', 'code']
FIELDS = list(INDICATOR_FIELDS)


def require(ok, message):
    if not ok:
        raise ValueError(message)


def ref(path):
    return {'file': path.resolve().relative_to(ROOT).as_posix(), 'sha256': sha256(path)}


def checked(rows):
    expected = {}
    for row in rows:
        path = (ROOT / row['file']).resolve()
        require(path.is_relative_to(ROOT) and path.is_file(), f'来源越界或不存在 {path}')
        if path not in expected:
            expected[path] = sha256(path)
        require(expected[path] == row['sha256'], f'来源指纹冲突 {path}')
    return [{'file': p.relative_to(ROOT).as_posix(), 'sha256': h} for p, h in expected.items()]


def market():
    annual = ROOT / 'outputs/long-backtest/latest-snapshot.json'
    manifest = read(annual)
    path = annual.parent / 'snapshots' / manifest['snapshotId'] / manifest['file']
    require(sha256(path) == manifest['sha256'], '年度行情指纹不符')
    valuation = DATA / 'valuations/data.sqlite'
    vm = read(valuation.with_name('manifest.json'))
    require(vm['status'] == 'ready' and not vm['requiredMemberGaps'] and sha256(valuation) == vm['sha256'],
            '冻结股本估值库不完整')
    core = load_market('000300')
    require(core['sourceDatabase'] == {'file': path.relative_to(ROOT).as_posix(), 'sha256': manifest['sha256']},
            '核验时年度库已变化')
    calendar = core['calendar']
    days = [d for d in calendar if START <= d <= END]
    first = calendar.index(days[0])
    require(len(days) == 727 and first >= 60 and len(core['stocks']) == 369, '日历、成分或预热不足')
    base = calendar[first - 1]
    core['warmup'] = calendar[first - 60]
    core['days'] = days
    core['sources'] = [core['sourceDatabase'], core['sourceMembership'], ref(DATA/'benchmarks/000300.XSHG.json'),
                       ref(ROOT/'outputs/long-backtest/pipeline/verified-symbol-mappings.csv'),
                       ref(Path(__file__).with_name('strategy_pool_history.py')),
                       ref(valuation.with_name('manifest.json')), {'file': valuation.relative_to(ROOT).as_posix(),
                                                                  'sha256': vm['sha256']}]
    core['benchmark'] = {'id': '000300.XSHG', 'source': '腾讯沪深300价格指数日线',
                         'rows': [{'date': r['date'], 'close': float(r['close'])}
                                  for r in core['benchmark'] if base <= r['date'] <= END]}
    bars = {}
    for code, stock in core['stocks'].items():
        stock['bars'] = [r for r in stock['bars'] if core['warmup'] <= r['date'] <= END]
        for bar in stock['bars']:
            bar['code'] = code
            require(bar['adjustflag'] == '3' and (bar['date'], code) not in bars, '原价标记或唯一性冲突')
            bars[bar['date'], code] = bar
        stock['bars'] = [r for r in stock['bars'] if r['date'] >= base]
    core['bars'] = bars
    core['members'] = {}
    for d in days:
        row = core['memberships'][d]
        codes = sorted(r['code'].split('.')[-1] for r in row['members'])
        require(len(codes) == len(set(codes)) == 300 and max(row['versionDates']) <= d
                and all(r['updateDate'] <= d for r in row['members']), d + ' 成分时点或数量冲突')
        core['members'][d] = codes
    print('年度、成分、基准与估值已载入', len(bars), flush=True)
    return core


def market_reason(row):
    if row['tradestatus'] == '0':
        return 'historical_nontrading'
    require(row['tradestatus'] == '1' and row['volume'] > 0 and row['amount'] > 0, '交易状态异常')
    if row['isST'] == '1':
        return 'historical_ST'
    require(row['isST'] == '0', 'ST状态不明')
    if row['listedSessions'] < 60:
        return 'listed_less_than_60_sessions'
    return None


def financial_scope():
    require(sha256(SCRIPT) == SCRIPT_HASH, '原财务策略脚本已变化')
    tree = ast.parse(SCRIPT.read_text(encoding='utf-8-sig'))
    functions = {n.name: n for n in tree.body if isinstance(n, ast.FunctionDef)}
    scope = {'pd': pd, 'np': np, 'HORIZONS': []}
    constants = {'INDEX_CODE', 'FACTOR_DAY_STEP', 'MIN_CROSS_SECTION', 'TOP_N', 'FACTOR_WEIGHTS'}
    for n in tree.body:
        if isinstance(n, ast.Assign) and isinstance(n.targets[0], ast.Name) and n.targets[0].id in constants:
            scope[n.targets[0].id] = ast.literal_eval(n.value)
    for name in ('rank01', 'bounded_peak_score', 'build_factor_table', 'score_strategy'):
        exec(compile(ast.Module([functions[name]], []), str(SCRIPT), 'exec'), scope)
    body = functions['build_price_base'].body
    i = next(i for i, n in enumerate(body) if ast.unparse(n).startswith('price = price.sort_values'))
    j = next(i for i, n in enumerate(body) if ast.unparse(n).startswith('for horizon in HORIZONS'))
    scope['rolling'] = compile(ast.Module(body[i:j], []), str(SCRIPT), 'exec')
    return scope


def daily_price(core, scope):
    # 原策略只使用成交额、量比和成交额稳定性。按信号日做前复权时，历史成交量
    # 乘以 当日因子/历史因子。量比的同一当日乘数约掉，只需除以当时已生效的因子。
    prices = []
    history = defaultdict(list)
    for (day, code), bar in core['bars'].items():
        history[code].append(bar)
    for code, bars in history.items():
        events = iter(sorted(core['stocks'][code]['adjustments'], key=lambda a: a['dividOperateDate']))
        pending = next(events, None)
        factor = 1.
        for r in sorted(bars, key=lambda b: b['date']):
            while pending and pending['dividOperateDate'] <= r['date']:
                require(pending.get('availableAt', '')[:10] <= r['date'], '复权事件来自未来')
                factor = float(pending['backAdjustFactor'])
                require(math.isfinite(factor) and factor > 0, '复权因子无效')
                pending = next(events, None)
            prices.append((r['date'], code, r['close'], r['volume'] / factor, r['amount']))
    frame = pd.DataFrame(prices, columns=KEY + ['close', 'volume', 'money'])
    frame['date'] = pd.to_datetime(frame.date)
    env = {'price': frame, 'np': np}
    exec(scope['rolling'], env)
    return env['price']


def load_valuations():
    path = DATA / 'valuations/data.sqlite'
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
        return {(day, code): (cap, turn, eff, pub) for day, code, cap, turn, eff, pub in db.execute(
            'SELECT date,code,market_cap,turnover_ratio,equity_effective_date,equity_available_date '
            'FROM valuations WHERE date>=? AND date<=?', (START, END))}


def valuations_for(capital, day, code):
    cap, turn, effective, published = capital[day, code]
    require(effective <= day and published <= day and cap > 0 and turn >= 0
            and math.isfinite(cap) and math.isfinite(turn), f'{day} {code} 估值时点或字段异常')
    return cap, turn


def asof_quarters(rows, members):
    """同日披露保守推迟。即使新季缺项，也不逐字段跨期寻找旧数。"""
    by_code = defaultdict(list)
    aliases = symbol_aliases()
    seen = set()
    for r in rows:
        code = aliases.get(r['code'], r['code'])
        period = r['period']
        published = date.fromisoformat(r['publishedDate']).isoformat()
        require((code, period) not in seen and published == r['publishedDate'], '披露版本或日期冲突')
        seen.add((code, period))
        require(set(r['values']) == set(FIELDS), '指标定义不完整')
        require(all(v is None or (type(v) in (int, float) and math.isfinite(v))
                    for v in r['values'].values()), '指标值异常')
        by_code[code].append(r)
    for series in by_code.values():
        series.sort(key=lambda x: x['period'], reverse=True)
    for d, codes in members.items():
        for c in codes:
            chosen = next((r for r in by_code[c] if r['publishedDate'] < d), None)
            require(chosen is not None, f'{d} {c} 没有当时可见的报告')
            yield d, c, chosen


def financial_table(core, rows):
    scope = financial_scope()
    prices = daily_price(core, scope)
    capital = load_valuations()
    marks, records, exclusions, paired = {}, [], {}, {}
    reasons, neutral, counts = Counter(), Counter(), Counter()
    coverage = defaultdict(Counter)
    full = Counter()
    for day, code, report in asof_quarters(rows, core['members']):
        reason = market_reason(core['bars'][day, code])
        if reason:
            exclusions[day, code] = reason
            continue
        values = report['values']
        available = [k for k in FIELDS if values[k] is not None]
        # 保留原 left join 语义，不以指标有无决定成分。中性排名只由原 rank01 执行。
        if len(available) == len(FIELDS):
            full[day] += 1
        cap, turn = valuations_for(capital, day, code)
        missing = [k for k in FIELDS if values[k] is None]
        for k in missing:
            reasons[str(report['reasons'][k])] += 1
            neutral[k] += 1
        coverage[day].update(available)
        counts[len(available)] += 1
        paired[day, code] = {'period': report['period'], 'publishedDate': report['publishedDate'],
                             'neutralFields': missing}
        marks.setdefault(pd.Timestamp(day), set()).add(code)
        records.append([day, code, cap, turn, *[values[k] for k in FIELDS]])
    minimum = {k: min(coverage[d][k] for d in core['days']) for k in FIELDS}
    print('每日各字段最少可用证券数', minimum, '排除', Counter(exclusions.values()), flush=True)
    require(len(marks) == 727 and min(map(len, marks.values())) >= scope['MIN_CROSS_SECTION'], '有效截面不足')
    require(min(minimum.values()) > 0 and min(full[d] for d in core['days']) > 0, '财务来源存在整日缺口')
    funda = pd.DataFrame(records, columns=KEY + ['market_cap', 'turnover_ratio'] + FIELDS)
    funda['date'] = pd.to_datetime(funda.date)
    liquid = funda[KEY].merge(prices, how='left', on=KEY, validate='one_to_one')
    require(np.isfinite(liquid[['money_ma20', 'money_stability', 'volume_ratio']]).all().all(), '量价预热缺失')
    scope.update(FACTOR_START=START, PRICE_START=core['warmup'], END_LIMIT=END,
                 build_price_base=lambda: (liquid, marks, list(marks), sorted(core['stocks'])),
                 fetch_fundamentals_for_days=lambda _: funda)
    table, metadata = scope['build_factor_table']()
    factors = list(metadata['factor_weights'])
    require(len(table) == len(records) and not table.duplicated(KEY).any()
            and np.isfinite(table[factors]).all().all() and (table[factors] >= 0).all().all()
            and (table[factors] <= 1).all().all() and not any('future' in c for c in table), '因子截面异常')
    # 逐日保留原研究排名与分数供平台二次比较。同分使用平台代码升序规则。
    top = {}
    for day, frame in table.groupby('date'):
        scored = scope['score_strategy'](frame)
        scored['strategy_score'] = scored.strategy_score.round(12)
        scored = scored.sort_values(['strategy_score', 'code'], ascending=[False, True])
        top[day.date().isoformat()] = list(zip(scored.code.iloc[:30], scored.strategy_score.iloc[:30]))
    stats = dict(originalFormula=metadata, eligible=len(records), dailyMinimum=minimum,
                 neutralFields=neutral, reasons=reasons, byFieldCount=counts, minCompletePerDay=min(full.values()),
                 top30ByFieldCount=Counter(8-len(paired[d, c]['neutralFields']) for d in top for c, _ in top[d]),
                 excluded=Counter(exclusions.values()), days=len(top), referenceTop30=top,
                 backtestExecuted=False)
    return table[KEY + factors].set_index(KEY).sort_index(), paired, exclusions, stats


def stage(core, strategy, table, sources, policy, evidence, excluded, paired=None):
    formula, version = (SCRIPT, SCRIPT_HASH) if strategy == QUALITY else flows.FORMULAS[strategy]
    require(sha256(formula) == version, '原公式已变化')
    refs = checked([*sources, ref(formula), ref(Path(__file__))])
    grouped = {}
    for day, frame in table.groupby(level='date', sort=True):
        d = day.date().isoformat()
        cut = d + 'T18:30:00+08:00'
        rows, skips = [], []
        for code, *nums in frame.droplevel('date').itertuples(name=None):
            bar = core['bars'][d, code]
            require(market_reason(bar) is None and (d, code) not in excluded, '因子截面包含失效样本')
            values = dict(zip(table.columns, nums))
            values.update(close=bar['close'], money=bar['amount'])
            item = dict(code=code, dataAsOf=d+'T15:00:00+08:00', availableAt=cut, values=values)
            if paired is not None:
                item['financialSource'] = paired[d, code]
            rows.append(item)
        members = core['members'][d]
        for c in members:
            if (d, c) in excluded:
                skips.append(dict(code=c, reason=excluded[d, c]))
        require(len(rows) >= 80 and sorted(r['code'] for r in rows+skips) == members, d+' 成分覆盖异常')
        grouped[d] = dict(asOf=cut, sourceVersion=version, membershipSource='中证官方历史成分调整公告与证券身份映射',
                          membershipAvailableAt=max(core['memberships'][d]['versionDates'])+'T15:00:00+08:00',
                          members=members, rows=rows, excluded=skips)
    require(sorted(grouped) == core['days'], '因子日期不符')
    require(sources and evidence in ('pointInTimeFinancials', 'historicalCapitalFlow'), '无证据')
    snapshot = dict(schema='pool-backtest-snapshot.v1', strategyId=strategy, variant='pool_original_rules_account_v1',
                    universe=core['universe'], period=core['period'], calendar=core['calendar'], stocks=core['stocks'],
                    benchmark=core['benchmark'], factorSnapshots=grouped, factorWarmupStart=core['warmup'],
                    sourceFiles=core['sources']+refs, sourceScriptSha256=version, sourcePolicy=policy,
                    inputEvidence={evidence: dict(verified=True, sourceFiles=refs)},
                    createdAt=datetime.now(timezone.utc).isoformat())
    folder = AUDIT / 'staging/outputs/pool-backtest/inputs' / strategy
    folder.mkdir(parents=True, exist_ok=True)
    tmp = folder / 'draft.tmp'
    with tmp.open('w', encoding='utf-8') as out:
        json.dump(snapshot, out, ensure_ascii=False, allow_nan=False, separators=(',', ':'))
    identifier = sha256(tmp)
    tmp.replace(folder / (identifier + '.json'))
    manifest = dict(strategyId=strategy, snapshotId=identifier, period=core['period'], stocks=len(core['stocks']),
                    factorDates=len(grouped), createdAt=snapshot['createdAt'])
    atomic(folder/'latest.json', manifest)
    print('隔离快照已写入', manifest, flush=True)


def validate_financial_evidence(proof):
    require(proof['schema'] == 'mquant-original-financial-screen.v1'
            and proof['timing'] == 'publishedDate strictly before decisionDate'
            and proof['laterComparisonUsedToFilter'] is False and len(proof['rows']) == 7201
            and proof['stats']['memberDays'] == 218100, '披露证据格式、数量或可得性不满足要求')
    inputs = checked(proof['sourceFiles'])
    require(ref(Path(__file__).with_name('audit_pit_strategy_evidence.py')) in inputs
            and ref(EVIDENCE.with_name('file-proof.json')) in inputs, '缺少原件或复核版本指纹')
    docs = {(r['code'], r['period'], r['announcementId']): r
            for r in read(EVIDENCE.with_name('file-proof.json'))['documents']}
    require(len(docs) == proof['stats']['documents'], '文档数量冲突')
    used = set()
    for row in proof['rows']:
        require(row['sources'] and set(row['reasons']) == {k for k in FIELDS if row['values'][k] is None}
                and all(row['reasons'].values()), '指标证据或缺失原因未列明')
        for s in row['sources']:
            key = row['code'], row['period'], s['announcementId']
            doc = docs[key]
            require(s['file'] == doc['file'] and s['sha256'] == doc['sha256']
                    and s['tableSha256'] == doc['table']['sha256'], '文档、抽取与证据指纹不符')
            used.add(key)
    require(used == docs.keys(), '存在未核对的文档版本')
    return inputs


def prepare_quality(core):
    identity = ref(EVIDENCE)
    proof = read(EVIDENCE)
    refs = validate_financial_evidence(proof)
    table, paired, excluded, stats = financial_table(core, proof['rows'])
    stats.update(evidence=identity, strategyId=QUALITY, checkedAt=datetime.now(timezone.utc).isoformat())
    audit = AUDIT / 'pit/factors.json'
    atomic(audit, stats)
    policy = ('巨潮定期报告原件按聚宽公开单季指标定义重建。只使用决策日前已公告版本，按期取最新，'
              '同日披露延至后续交易日。各字段独立验证，未列示、无法核实或分母无效均留空，'
              '按原脚本左连接及rank01缺项中性排名处理，保留逐行可追溯原因；未用以后修订值。'
              '沪深300逐日历史成员，停牌等按平台排除。市值换手按历史可见股本，量比按当日可知复权因子，'
              '18:30为重建信号时点。未证明与聚宽供应商逐值相等。')
    stage(core, QUALITY, table, [identity, ref(audit), *refs], policy, 'pointInTimeFinancials', excluded, paired)


def prepare_funds(core, path):
    path = path.resolve()
    manifest = read(path)
    review = read(flows.checked(path.parent, manifest['review']))
    require(review.get('provider') and not any(text in review['provider'].lower()
            for text in ('synthetic', 'sina', 'fixture', 'test', '新浪', '模拟')), '不得发布测试或异口径资金流')
    files = [path, Path(flows.__file__), *[flows.checked(path.parent, manifest[k]) for k in ('data', 'review')],
             *[flows.checked(path.parent, review[k]) for k in
               ('rawSource', 'classificationEvidence', 'availabilityEvidence', 'marketEvidence')]]
    refs = [ref(f) for f in files]
    dates = [d for d in core['calendar'] if d >= core['warmup']]
    members = {d: set(c) for d, c in core['members'].items()}
    statuses = defaultdict(dict)
    for (d, c), bar in core['bars'].items():
        statuses[c][d] = bar['tradestatus']
    context = dates, members, statuses
    frame = flows.load_verified(path)
    valuations = load_valuations()
    required, _, eligible = flows.expected_observations(*context)
    indexed = frame.set_index(KEY)
    require(not required.difference(indexed.index), '资金流统一表缺失交易行情或预热')
    for d, c, money, cap, turn in indexed.loc[sorted(required),
            ['money', 'market_cap', 'turnover_ratio']].reset_index().itertuples(index=False, name=None):
        require(math.isclose(money, core['bars'][d, c]['amount'], abs_tol=.01), '资金成交额与年度库不一致')
        if c in eligible.get(d, set()):
            actual_cap, actual_turn = valuations_for(valuations, d, c)
            require(math.isclose(cap, actual_cap, rel_tol=1e-6, abs_tol=.01) and
                    math.isclose(turn, actual_turn, rel_tol=1e-6, abs_tol=.01), '资金估值与股本库不一致')
    excluded = {(d, c): reason for d, codes in members.items() for c in codes
                if (reason := market_reason(core['bars'][d, c]))}
    result = flows.prepare(path, context=context)
    for sid, table in result.items():
        stage(core, sid, table, refs, '原资金流分档，净额万元、净占比百分数。收盘至18:30间可见，'
              '逐笔来源及分类、方向、分母、停牌规则、时点另附核验，原公式使用五日资金和二十日量价预热。'
              '日线原价撮合，历史成分及公司行动来自年度库。', 'historicalCapitalFlow', excluded)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    opts = parser.add_mutually_exclusive_group(required=True)
    opts.add_argument('--financial', action='store_true')
    opts.add_argument('--flow-manifest', type=Path)
    opts.add_argument('--flow-check', action='store_true')
    args = parser.parse_args()
    if args.flow_check:
        result = flows.current_check()
        atomic(AUDIT/'flow-check.json', result)
        print(result['sinaBlockers'], result['gaps'])
    elif args.financial:
        prepare_quality(market())
    else:
        prepare_funds(market(), args.flow_manifest)


if __name__ == '__main__':
    main()

