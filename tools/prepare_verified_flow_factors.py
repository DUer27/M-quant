"""只在内存中准备原资金策略因子，不发布快照，不运行账户回测。

输入清单的 data、review 均为带 file 和 sha256 的文件引用，路径相对清单。
data 为一行一个证券交易日的 CSV。availableAt 为该行所有输入最晚可用时点。
review 为独立核验 JSON，绑定 dataSha256、校验规则及各项证据原件。
"""
from __future__ import annotations

import ast
import json
import sqlite3
from collections import deque
from contextlib import closing
from pathlib import Path

import numpy as np
import pandas as pd

from audit_sina_flow_history import AUDIT, LATEST, TARGET_MEMBERS, evidence
from strategy_pool_history import ROOT, read, sha256, symbol_aliases

SCRIPTS = ROOT / 'outputs/sources/joinquant/scripts'
CAPITAL = 'capital_follow_v0'
KLINE = 'money_flow_kline_confirmation_v0'
FORMULAS = {
    CAPITAL: (SCRIPTS / 'm_quant_capital_follow_strategy_backtest.py',
              '877ed626ba797a48cef431539544f8f944e66fd5c0b06a40d2fe36158be9f5f2'),
    KLINE: (SCRIPTS / 'm_quant_money_flow_kline_confirmation_strategy_backtest_20260709.py',
            'd2ece6fb6b8676618e821ece409acc4899a78d6aa89ae787dfdd1f8728d4de20'),
}
GROUPS = ('main', 'xl', 'l', 's')
FLOW = [f'net_{measure}_{group}' for group in GROUPS for measure in ('amount', 'pct')]
PRICES = ['open', 'high', 'low', 'close', 'volume', 'money']
VALUES = ['turnover_ratio', 'market_cap']
KEY = ['date', 'code']
CHECKS = {
    'classification': 'JoinQuant.get_money_flow',
    'amountUnit': 'CNY_10000', 'ratioUnit': 'percent', 'moneyUnit': 'CNY',
    'priceBasis': 'pre_as_of_signal', 'turnoverUnit': 'percent',
    'orderGroupingVerified': True, 'directionVerified': True, 'denominatorVerified': True,
    'pointInTimeVerified': True, 'availableAtVerified': True, 'suspensionPolicyVerified': True,
}


def checked(directory, reference):
    path = directory / reference['file']
    if not path.is_file() or not path.stat().st_size or sha256(path) != reference['sha256']:
        raise ValueError(f'证据缺失或指纹不符 {path.name}')
    return path


def load_verified(path):
    manifest = read(path)
    data = checked(path.parent, manifest['data'])
    review = read(checked(path.parent, manifest['review']))
    if review.get('dataSha256') != manifest['data']['sha256'] or not review.get('provider'):
        raise ValueError('未核验当前数据来源')
    for field, expected in CHECKS.items():
        if review.get(field) != expected or type(review[field]) is not type(expected):
            raise ValueError(f'口径未通过 {field}')
    for key in ('rawSource', 'classificationEvidence', 'availabilityEvidence', 'marketEvidence'):
        if not review.get(key):
            raise ValueError(f'缺失证据 {key}')
        checked(path.parent, review[key])
    frame = pd.read_csv(data, dtype={'code': str, 'date': str, 'availableAt': str})
    if set(frame) != set(KEY + PRICES + VALUES + FLOW + ['availableAt']) or frame.empty:
        raise ValueError('统一输入列不完整或夹带非输入列')
    if frame.duplicated(KEY).any() or not frame.code.str.fullmatch(r'[0-9]{6}').fillna(False).all():
        raise ValueError('日期代码重复或身份不合法')
    if not frame.date.str.fullmatch(r'\d{4}-\d\d-\d\d').fillna(False).all():
        raise ValueError('输入日期无效')
    if not frame.availableAt.str.contains(r'(?:Z|[+-]\d\d:\d\d)$').fillna(False).all():
        raise ValueError('输入缺少可见时区')
    visible = pd.to_datetime(frame.availableAt, format='ISO8601', utc=True)
    local = pd.to_datetime(frame.date + 'T00:00:00+08:00', utc=True)
    delay = visible - local
    if not delay.between(pd.Timedelta(hours=15), pd.Timedelta(hours=18, minutes=30)).all():
        raise ValueError('输入未在当日收盘至北京时间18:30之间可见')
    if review['provider'] == 'JoinQuant.get_money_flow' and review.get('earlyPublicationVerified') is not True:
        raise ValueError('原接口通常20:00更新，缺少早于决策时点的逐日证据')
    values = PRICES + FLOW + VALUES
    for column in values:
        if pd.api.types.is_bool_dtype(frame[column]):
            raise ValueError(f'字段类型无效 {column}')
        frame[column] = pd.to_numeric(frame[column], errors='raise')
    if not np.isfinite(frame[PRICES]).all().all() or (frame[PRICES] <= 0).any().any():
        raise ValueError('存在缺失、非有限值或无成交样本')
    if ((frame.high < frame[['open', 'close', 'low']].max(axis=1)) |
            (frame.low > frame[['open', 'close', 'high']].min(axis=1)) | (frame.turnover_ratio < 0)).any():
        raise ValueError('日线或换手率无效')
    # 金额与占比均允许两位小数的舍入误差。主力是超大单与大单之和。
    if ((frame.net_amount_main - frame.net_amount_xl - frame.net_amount_l).abs() > .015001).any():
        raise ValueError('主力金额拆分不符')
    for group in GROUPS:
        amount, ratio = frame['net_amount_' + group], frame['net_pct_' + group]
        tolerance = .005001 + 5000.01 / frame.money
        if ((ratio.abs() > 100) | ((ratio - amount * 1e6 / frame.money).abs() > tolerance)).any():
            raise ValueError(f'净额或占比单位、分母不符 {group}')
    return frame


def expected_observations(days, members, statuses):
    """独立行情日历驱动覆盖检查，不从收到的资金流反推应有日期。"""
    required, flow_required, eligible = set(), set(), {d: set() for d in members}
    for code in set.union(*members.values()):
        history = deque(maxlen=20)
        for day in days:
            active = code in members.get(day, ())
            status = statuses[code].get(day)
            if status == '1':
                history.append(day)
            elif status != '0' and (active or history):
                history.clear()
                if active:
                    raise ValueError(f'{day} {code}交易状态不明')
            if active and status == '1':
                if len(history) < 20:
                    raise ValueError(f'{day} {code}日线预热不足')
                required.update((d, code) for d in history)
                flow_required.update((d, code) for d in list(history)[-5:])
                eligible[day].add(code)
    if any(len(codes) < 80 for codes in eligible.values()):
        raise ValueError('有效成分不足80只，不生成该区间完整输入')
    return required, flow_required, eligible


def project_context():
    members = {d: set(codes) for d, codes in read(TARGET_MEMBERS)['memberships'].items()
               if '2023-01-01' <= d <= '2025-12-31'}
    snap = read(LATEST)
    path = ROOT / 'outputs/long-backtest/snapshots' / snap['snapshotId'] / snap['file']
    if sha256(path) != snap['sha256']:
        raise ValueError('年度行情指纹不符')
    aliases = symbol_aliases()
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
        days = [r[0] for r in db.execute("""SELECT date FROM calendar WHERE date BETWEEN
                                         '2022-01-01' AND '2025-12-31' ORDER BY date""")]
        if (len(members) != 727 or sorted(members) != [d for d in days if d >= '2023-01-01']
                or any(len(codes) != 300 for codes in members.values())):
            raise ValueError('沪深300历史成员覆盖不完整')
        statuses = {code: dict(db.execute("""SELECT date,json_extract(payload,'$.tradestatus')
                                             FROM bars WHERE code=? AND date BETWEEN ? AND ?""",
                                          (aliases.get(code, code), days[0], days[-1])))
                    for code in set.union(*members.values())}
    return days, members, statuses


def original(strategy):
    """只装入固定指纹的本地因子函数。用空 HORIZONS 使输出仅含特征。"""
    path, digest = FORMULAS[strategy]
    if sha256(path) != digest:
        raise ValueError(f'{strategy}原公式发生变化，需重新核对')
    tree = ast.parse(path.read_text(encoding='utf-8-sig'))
    functions = {n.name: n for n in tree.body if isinstance(n, ast.FunctionDef)}
    scope = {'pd': pd, 'np': np, 'HORIZONS': []}
    constants = {'INDEX_CODE', 'FACTOR_DAY_STEP', 'MIN_CROSS_SECTION', 'TOP_N', 'FACTOR_WEIGHTS', 'MONEY_FLOW_BATCH'}
    for n in tree.body:
        if isinstance(n, ast.Assign) and isinstance(n.targets[0], ast.Name) and n.targets[0].id in constants:
            scope[n.targets[0].id] = ast.literal_eval(n.value)
    for name in ('rank01', 'fetch_money_flow', 'build_factor_table'):
        exec(compile(ast.Module([functions[name]], []), str(path), 'exec'), scope)
    price = functions['build_price_base'].body
    start = next(i for i, n in enumerate(price) if ast.unparse(n).startswith('price = price.sort_values'))
    end = next(i for i, n in enumerate(price) if ast.unparse(n).startswith('for horizon in HORIZONS'))
    scope['price_features'] = compile(ast.Module(price[start:end], []), str(path), 'exec')
    return scope


def prepare(path, *, context=None):
    """两策略复用同一组原始滚动特征，返回各自的内存因子表。"""
    frame = load_verified(path)
    required, flow_required, eligible = expected_observations(*(context if context is not None else project_context()))
    indexed = frame.set_index(KEY)
    missing = required.difference(indexed.index)
    if missing:
        raise ValueError(f'实际交易日或预热缺口 {len(missing)} 条，最早 {min(missing)}')
    # 资金流只读最近五个应交易日。更早的二十日量比预热无需资金流。
    if not np.isfinite(indexed.loc[sorted(flow_required), FLOW]).all().all():
        raise ValueError('资金流五日窗口缺口')
    valuation = indexed.loc[[(day, c) for day, codes in eligible.items() for c in codes], VALUES]
    if not np.isfinite(valuation).all().all() or (valuation.market_cap <= 0).any():
        raise ValueError('当日换手率或市值缺口')
    frame = indexed.loc[sorted(required)].reset_index()
    frame['date'] = pd.to_datetime(frame.date)
    dates = {pd.Timestamp(day): codes for day, codes in sorted(eligible.items())}
    codes = sorted(frame.code.unique())
    scopes = {sid: original(sid) for sid in FORMULAS}
    shared = scopes[CAPITAL]
    shared.update(PRICE_START=frame.date.min(), END_LIMIT=frame.date.max())
    flow_source = indexed.loc[sorted(flow_required), FLOW].reset_index()
    shared['get_money_flow'] = lambda batch, **_: flow_source.loc[flow_source.code.isin(batch)]
    flow = shared['fetch_money_flow'](codes)
    price_scope = {'price': frame[KEY + PRICES], 'np': np}
    exec(shared['price_features'], price_scope)
    price, values = price_scope['price'], frame[KEY + VALUES]
    results = {}
    for strategy, scope in scopes.items():
        scope.update(FACTOR_START=min(dates), PRICE_START=frame.date.min(), END_LIMIT=frame.date.max(),
                     build_price_base=lambda: (price, dates, list(dates), codes),
                     fetch_money_flow=lambda _: flow, fetch_fundamentals_for_days=lambda _: values)
        table, metadata = scope['build_factor_table']()
        factors = list(metadata['factor_weights'])
        if (len(table) != sum(map(len, dates.values())) or table.duplicated(KEY).any()
                or not np.isfinite(table[factors]).all().all() or any('future' in c for c in table)):
            raise ValueError('因子截面不完整或出现未来字段')
        results[strategy] = table[KEY + factors].set_index(KEY).sort_index()
    pd.testing.assert_frame_equal(results[CAPITAL], results[KLINE][results[CAPITAL].columns], check_exact=True)
    return results


def current_check():
    audit = AUDIT / 'coverage.json'
    history = read(audit)
    database = checked(ROOT, history['artifacts'][0])
    docs = AUDIT.parent / 'flow-sources/raw'
    manual = docs / 'jq-sdk-help.response'
    text = manual.read_text(encoding='utf-8')
    pos = text.index('>get_money_flow<')
    if '盘后20:00更新' not in text[pos:pos + 160]:
        raise ValueError('需要重新核对聚宽原接口更新时点')
    with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True)) as db:
        gap = dict(db.execute("""SELECT date,count(*) FROM member_coverage WHERE status='missing'
                                 GROUP BY date ORDER BY date"""))
        columns = {r[1] for r in db.execute('PRAGMA table_info(raw_flow)')}
        suspended = db.execute("""SELECT count(*) FROM member_coverage JOIN raw_flow USING(code,date)
                                  WHERE status='suspended' AND date>='2023-01-01'""").fetchone()[0]
    blockers = []
    if gap:
        blockers.append('missing_traded_rows')
    if not set(FLOW).issubset(columns) or history.get('joinquantFieldEquivalenceVerified') is not True:
        blockers.append('classification_unverified')
    if history.get('netAmountUnit') != CHECKS['amountUnit']:
        blockers.append('amount_unit_mismatch')
    if history.get('availableAtVerified') is not True:
        blockers.append('visibility_unverified')
    if not blockers:
        raise ValueError('当前来源发生变化，需用独立核验证据重新检查')
    return {'schema': 'mquant-verified-flow-check.v1', 'status': 'blocked', 'strategies': list(FORMULAS),
            'decisionTime': '18:30+08:00', 'joinquantDocumentedUpdate': '20:00+08:00',
            'joinquantBlocker': 'documented_update_after_decision', 'sinaBlockers': blockers,
            'gaps': gap, 'targetSuspendedWithRawRows': suspended, 'missingColumns': sorted(set(FLOW) - columns),
            'checks': CHECKS, 'requiredColumns': KEY + PRICES + VALUES + FLOW + ['availableAt'],
            'sources': [evidence(p) for p in [audit, database, manual, docs / 'jq-stock.response',
                        Path(__file__).resolve(), *[x[0] for x in FORMULAS.values()]]],
            'snapshotPublished': False, 'backtestExecuted': False}


if __name__ == '__main__':
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--verified-manifest', type=Path, help='核验过的统一输入清单，仅在内存中检查因子')
    args = parser.parse_args()
    if args.verified_manifest:
        print({key: len(value) for key, value in prepare(args.verified_manifest).items()})
    else:
        print(json.dumps(current_check(), ensure_ascii=False, indent=2))
