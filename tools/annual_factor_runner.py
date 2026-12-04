"""复用原策略批量公式：单证券滚动预处理、完整日截面打分，SQLite落盘限制内存。"""
import ast
import copy
import hashlib
import json
import math
import sqlite3
import zlib
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

from annual_factor_batch import batch_formula, adjusted_price_frame, _restore_boundary_rows
from core_backtest_factors import FACTOR_NAMES
from prepare_long_backtest import ROOT, atomic, digest, read

INPUTS = ('meta.json', 'calendar.jsonl', 'securities.jsonl', 'bars.jsonl', 'memberships.jsonl', 'actions.jsonl')
ZERO_VOLUME_UNDEFINED = ('volume_price_confirmation', 'technical_composite', 'crowding_risk')


@contextmanager
def factor_workspace(folder, identity):
    """保留已提交的计算检查点；输入和执行版本完全相同才允许复用。"""
    key = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
    work = folder/('cache-'+key)
    work.mkdir(parents=True, exist_ok=True)
    atomic(work/'identity.json', identity)
    yield work


def factor_payload(row, connection, day):
    """保留原公式的无定义值，仅识别有原始停牌证据的20日零成交边界。"""
    values = {k: float(row[k]) for k in FACTOR_NAMES}
    undefined = [k for k, v in values.items() if not math.isfinite(v)]
    if not undefined:
        if any(not 0 <= v <= 1 for k, v in values.items() if k != 'kline_event_score'):
            raise ValueError(day+' '+row['code']+'因子超出原公式范围')
        return values, None
    if set(undefined) != set(ZERO_VOLUME_UNDEFINED) or any(not math.isnan(values[k]) for k in undefined):
        raise ValueError(day+' '+row['code']+'存在未解释的原公式非有限因子：'+','.join(undefined))
    records = connection.execute('SELECT date,payload FROM raw WHERE code=? AND date<=? ORDER BY date DESC LIMIT 20', (row['code'], day)).fetchall()
    bars = [(d, json.loads(p)) for d, p in records]
    bars = [(d, json.loads(p) if isinstance(p, str) else p) for d, p in bars]
    if (len(bars) != 20 or bars[0][0] != day
            or any(b.get('tradestatus') != '0' or b.get('volume') != 0 or b.get('amount') != 0 for _, b in bars)):
        raise ValueError(day+' '+row['code']+'无定义因子缺少连续20日零成交停牌证据')
    for key, value in values.items():
        if key not in undefined and key != 'kline_event_score' and not 0 <= value <= 1:
            raise ValueError(day+' '+row['code']+'因子超出原公式范围')
    availability = {'reason': 'zero_volume_20_sessions', 'undefinedFactors': list(ZERO_VOLUME_UNDEFINED),
                    'windowStart': bars[-1][0], 'windowEnd': day, 'sessions': 20}
    return {'schema': 'mquant-factor-values.v2', 'values': {k: None if k in undefined else v for k, v in values.items()},
            'availability': availability}, availability


def stream_formula(base, script):
    """按原AST计算时序指标，截面表达式直接复用；不改公式或排名股票池。"""
    _, version = batch_formula(base, script)
    tree = ast.parse((base / 'factor-batch-formula.py').read_text(encoding='utf-8'))
    original = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == 'calculate_original_factors')
    index = next(i for i, n in enumerate(original.body) if isinstance(n, ast.For)
                 and isinstance(n.target, ast.Tuple))
    prefix = original.body[:index]
    def assigned(node, name):
        return isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == name for t in node.targets)
    prepare = ast.FunctionDef(name='prepare_indicators', args=ast.arguments(posonlyargs=[], args=[ast.arg(arg='price')],
                              kwonlyargs=[], kw_defaults=[], defaults=[]),
                              body=[copy.deepcopy(n) for n in prefix if not any(assigned(n, k) for k in ('rows', '_date_positions', '_raw_by_code'))]
                                   + [ast.Return(value=ast.Name(id='price', ctx=ast.Load()))], decorator_list=[])
    daily = copy.deepcopy(original)
    daily.name = 'calculate_day_factors'
    daily.args.args.append(ast.arg(arg='_raw_by_code'))
    daily.body = [copy.deepcopy(n) for n in prefix if assigned(n, 'rows') or assigned(n, '_date_positions')] + copy.deepcopy(original.body[index:])
    module = ast.fix_missing_locations(ast.Module(body=[n for n in tree.body if n is not original] + [prepare, daily], type_ignores=[]))
    code = ast.unparse(module)
    namespace = {'pd': pd, 'np': np, 'MIN_CROSS_SECTION': 80, '_restore_boundary_rows': _restore_boundary_rows,
                 '_batch_stats': {'recomputedRows': 0}}
    exec(compile(module, 'original_factor_streaming', 'exec'), namespace)
    (base / 'factor-stream-formula.py').write_text(code, encoding='utf-8')
    version['streamExecutionSha256'] = hashlib.sha256(code.encode()).hexdigest()
    version['componentSha256'] = digest(Path(__file__))
    version['dependenciesSha256'] = {name: digest(Path(__file__).with_name(name))
        for name in ('annual_factor_batch.py', 'core_backtest_factors.py')}
    return namespace['prepare_indicators'], namespace['calculate_day_factors'], version


def load_jsonl(path):
    with path.open(encoding='utf-8-sig') as stream:
        for number, line in enumerate(stream, 1):
            if not line.strip():
                continue
            try:
                yield json.loads(line, parse_constant=lambda value: (_ for _ in ()).throw(ValueError('非法数值'+value)))
            except ValueError as error:
                raise ValueError(f'{path.name}:{number} {error}') from error


def validate_bar(row, code, calendar, *, require_execution_fields=True):
    if row.get('code') != code or row.get('date') not in calendar or row.get('adjustflag') != '3':
        raise ValueError(code+'证券、日期或原价口径不符')
    if row.get('tradestatus') not in ('0', '1') or (require_execution_fields and row.get('isST') not in ('0', '1')):
        raise ValueError(code+' '+row.get('date', '')+'缺少逐日状态')
    if not require_execution_fields and row.get('isST') not in ('0','1',None):
        raise ValueError(code+'预热ST字段无效')
    if row.get('imputed') or row.get('usesFutureData'):
        raise ValueError(code+'含未来插值，只能进入独立探索性回测')
    keys = ['open', 'high', 'low', 'close', 'volume', 'amount']
    if require_execution_fields or row.get('preclose') is not None:
        keys.append('preclose')
    values = {key: float(row[key]) for key in keys}
    positive = ['open','high','low','close']+(['preclose'] if 'preclose' in values else [])
    if not all(math.isfinite(v) for v in values.values()) or min(values[k] for k in positive) <= 0:
        raise ValueError(code+'无效量价字段')
    if min(values['volume'], values['amount']) < 0 or (row['tradestatus'] == '1' and values['volume'] <= 0):
        raise ValueError(code+'成交量额无效')
    if values['high'] < max(values['low'], values['open'], values['close']) or values['low'] > min(values['high'], values['open'], values['close']):
        raise ValueError(code+'OHLC关系无效')
    day = row['date']
    for key in ('dataAvailableAt', 'availableAt'):
        if row.get(key) and not known_at(row[key], day):
            raise ValueError(code+' '+day+'量价来自未来或可见时间无效')
    return {**row, **values}


def known_at(value, day):
    try:
        stamp = datetime.fromisoformat(value.replace('Z', '+00:00'))
        return stamp.tzinfo is not None and stamp <= datetime.fromisoformat(day+'T18:30:00+08:00')
    except (ValueError, AttributeError, TypeError):
        return False


class Histories:
    def __init__(self, connection, day):
        self.connection, self.day = connection, day

    def __getitem__(self, code):
        rows = self.connection.execute('SELECT date,raw_close,raw_volume,adjustment_factor FROM history WHERE code=? AND date<=? ORDER BY date', (code, self.day)).fetchall()
        frame = pd.DataFrame(rows, columns=['date', 'raw_close', 'raw_volume', 'adjustment_factor'])
        frame['date'] = pd.to_datetime(frame['date'])
        return frame


def run_factors(bundle, output, script_path, expected_codes=None, progress=lambda value: None, expected_calendar=None):
    missing = [name for name in INPUTS if not (bundle / name).exists()]
    if missing:
        raise ValueError('尚无通过第二阶段的标准输入：'+','.join(missing))
    meta = read(bundle / 'meta.json')
    if (meta.get('schema') != 'mquant-long-snapshot.v1' or meta.get('universe', {}).get('id') != 'all_a'
            or meta.get('universe', {}).get('membership') != 'point_in_time'):
        raise ValueError('因子重算必须使用历史全A逐日成员输入')
    if meta.get('minListedTradingDays') != 126:
        raise ValueError('原策略年度准入须明确126交易日上市与预热要求')
    for key in ('historicalMembership', 'delistedCoverage', 'symbolHistory', 'corporateActions', 'tradingStatus'):
        item = meta.get('evidence', {}).get(key, {})
        if item.get('verified') is not True or not item.get('source'):
            raise ValueError('因子输入证据缺失：'+key)
    calendar = [r['date'] for r in load_jsonl(bundle/'calendar.jsonl')]
    if calendar != sorted(set(calendar)):
        raise ValueError('因子日历必须唯一且升序')
    days = [d for d in calendar if '2023-01-01' <= d <= '2025-12-31']
    if not days or calendar.index(days[0]) < 126:
        raise ValueError('缺少126个交易日的前置预热日历')
    if expected_calendar is not None and days != [d for d in expected_calendar if '2023-01-01' <= d <= '2025-12-31']:
        raise ValueError('输入日历与三年完整交易日历不一致，禁止缩短区间')
    calendar_set, day_set = set(calendar), set(days)
    base_date=calendar[calendar.index(days[0])-1]
    for year in (2023, 2024, 2025):
        evidence = meta.get('calendarYears', {}).get(str(year), {})
        if evidence.get('verified') is not True or not evidence.get('source') or evidence.get('sessions') != sum(d.startswith(str(year)) for d in days):
            raise ValueError(str(year)+'年日历未完整核验')
    stocks = {}
    for row in load_jsonl(bundle/'securities.jsonl'):
        code = row['code']
        if code in stocks:
            raise ValueError('证券主表重复：'+code)
        stocks[code] = row
    if expected_codes is not None and set(stocks) != set(expected_codes):
        raise ValueError('输入证券与已验收历史全A主表不一致，禁止缩池')
    actions = {c: [] for c in stocks}
    for row in load_jsonl(bundle/'actions.jsonl'):
        value = row['payload']
        if isinstance(value, str):
            value = json.loads(value)
        if row['code'] not in actions or value.get('kind') not in ('adjustment', 'dividend'):
            raise ValueError('公司行动身份或类别无效')
        if value['kind'] == 'adjustment':
            actions[row['code']].append(value['row'])
    inputs = {name: digest(bundle/name) for name in INPUTS}
    script = script_path.read_text(encoding='utf-8-sig')
    folder = output / 'factor-run'
    prepare, compute, version = stream_formula(folder/'formula', script)
    folder.mkdir(parents=True, exist_ok=True)
    target = bundle / 'factors.jsonl'
    # 工作库不是正式快照；检查点可恢复，完整因子文件仅在成功后原子发布。
    with factor_workspace(folder, {'inputs': inputs, 'formula': version}) as work:
        connection = sqlite3.connect(Path(work)/'features.sqlite')
        try:
            connection.executescript('''PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-131072;
                CREATE TABLE IF NOT EXISTS raw(code TEXT,date TEXT,payload TEXT,PRIMARY KEY(code,date)) WITHOUT ROWID;
                CREATE TABLE IF NOT EXISTS members(date TEXT,code TEXT,available_at TEXT,source TEXT,PRIMARY KEY(date,code)) WITHOUT ROWID;
                CREATE TABLE IF NOT EXISTS features(date TEXT,code TEXT,payload BLOB,PRIMARY KEY(date,code)) WITHOUT ROWID;
                CREATE TABLE IF NOT EXISTS history(code TEXT,date TEXT,raw_close REAL,raw_volume REAL,adjustment_factor REAL,PRIMARY KEY(code,date)) WITHOUT ROWID;
                CREATE TABLE IF NOT EXISTS checkpoints(name TEXT PRIMARY KEY);
                CREATE TABLE IF NOT EXISTS completed(code TEXT PRIMARY KEY);''')
            def insert_file(name, table, sql, convert):
                if connection.execute('SELECT 1 FROM checkpoints WHERE name=?', (name,)).fetchone():
                    return
                connection.execute('DELETE FROM '+table)
                connection.commit()
                batch = []
                for item in load_jsonl(bundle/name):
                    batch.append(convert(item))
                    if len(batch) >= 10000:
                        connection.executemany(sql, batch)
                        connection.commit()
                        batch.clear()
                connection.executemany(sql, batch)
                connection.execute('INSERT INTO checkpoints VALUES(?)', (name,))
                connection.commit()
            insert_file('bars.jsonl', 'raw', 'INSERT INTO raw VALUES(?,?,?)', lambda r: (r['code'], r['date'], json.dumps(r['payload'], separators=(',', ':'))))
            insert_file('memberships.jsonl', 'members', 'INSERT INTO members VALUES(?,?,?,?)', lambda r: (r['date'], r['code'], r['available_at'], r['source']))
            if connection.execute('SELECT code FROM raw WHERE code NOT IN (SELECT DISTINCT code FROM members) LIMIT 1').fetchone():
                raise ValueError('存在历史成员以外的证券行情')
            completed = {r[0] for r in connection.execute('SELECT code FROM completed')}
            for index, (code, stock) in enumerate(sorted(stocks.items())):
                if code in completed:
                    continue
                bars = []
                for (payload,) in connection.execute('SELECT payload FROM raw WHERE code=? ORDER BY date', (code,)):
                    value = json.loads(payload)
                    if isinstance(value, str):
                        value = json.loads(value)
                    # 预热只使用OHLCV和复权值；基准日及实际运行期仍严格核验全部执行字段。
                    bars.append(validate_bar(value, code, calendar_set,
                        require_execution_fields=value.get('date','') >= base_date))
                expected = [d for d in calendar if stock['ipo_date'] <= d <= days[-1] and (not stock.get('out_date') or d < stock['out_date'])]
                if [r['date'] for r in bars] != expected:
                    raise ValueError(code+'预热或运行期行情不完整，不能跳过缺行')
                events = actions[code]
                event_days = [r['dividOperateDate'] for r in events]
                if (len(event_days) != len(set(event_days))
                        or any('2023-01-01'<=d<=days[-1] and d not in calendar_set for d in event_days)
                        or any(not math.isfinite(float(r['backAdjustFactor'])) or float(r['backAdjustFactor']) <= 0 for r in events)):
                    raise ValueError(code+'复权因子重复、运行期事件日期不在交易日历或数值无效')
                frame = adjusted_price_frame({code: {'bars': bars, 'adjustments': events}}, days[-1])
                features = prepare(frame)
                connection.executemany('INSERT INTO history VALUES(?,?,?,?,?)',
                    [(code, str(r['date'])[:10], r['raw_close'], r['raw_volume'], r['adjustment_factor']) for r in frame.to_dict('records')])
                status = {r['date']: r for r in bars}
                history_counts = {d: i+1 for i, d in enumerate(expected)}
                items = []
                for row in features.to_dict('records'):
                    day = str(row['date'])[:10]
                    if day not in day_set:
                        continue
                    row['date'] = day
                    raw = status[day]
                    row['isST'] = raw['isST']
                    row['listedSessions'] = raw.get('listedSessions')
                    row['historyRows'] = history_counts[day]
                    payload = zlib.compress(json.dumps(row, separators=(',', ':'), allow_nan=True).encode(), 1)
                    items.append((day, code, payload))
                connection.executemany('INSERT INTO features VALUES(?,?,?)', items)
                connection.execute('INSERT INTO completed VALUES(?)', (code,))
                if index % 100 == 0 or index+1 == len(stocks):
                    connection.commit()
                    progress({'phase': 'factor_indicators', 'processed': index+1, 'total': len(stocks)})
            connection.commit()
            count, minimum, maximum, undefined_rows = 0, None, None, 0
            undefined_cases = []
            temporary = Path(work)/'factors.jsonl'
            with temporary.open('w', encoding='utf-8', newline='\n') as stream:
                for index, day in enumerate(days):
                    members = connection.execute('SELECT code,available_at,source FROM members WHERE date=? ORDER BY code', (day,)).fetchall()
                    active = {c for c, s in stocks.items() if s['ipo_date'] <= day and (not s.get('out_date') or day < s['out_date'])}
                    if {r[0] for r in members} != active or any(not r[2] or not known_at(r[1], day) for r in members):
                        raise ValueError(day+'历史全A成员或可见时间不完整')
                    rows = [json.loads(zlib.decompress(r[0])) for r in connection.execute('SELECT payload FROM features WHERE date=? ORDER BY code', (day,))]
                    if {r['code'] for r in rows} != active:
                        raise ValueError(day+'全A截面缺行情')
                    eligible = set()
                    for row in rows:
                        listed = row['listedSessions']
                        if not isinstance(listed, int) or isinstance(listed, bool) or listed < row['historyRows']:
                            raise ValueError(day+' '+row['code']+'上市交易天数缺失或无效')
                        if row['isST'] == '0' and listed >= 126:
                            if row['historyRows'] < 126:
                                raise ValueError(day+' '+row['code']+'实际预热不足126条')
                            eligible.add(row['code'])
                    if len(eligible) < 80:
                        raise ValueError(day+'合格截面少于原公式80只下限')
                    frame = pd.DataFrame(rows)
                    frame['date'] = pd.to_datetime(frame['date'])
                    actual = compute(frame, {pd.Timestamp(day): eligible}, Histories(connection, day))
                    if set(actual['code']) != eligible or len(actual) != len(eligible):
                        raise ValueError(day+'原公式未生成完整因子截面')
                    for row in actual.sort_values('code').to_dict('records'):
                        values, availability = factor_payload(row, connection, day)
                        if availability:
                            undefined_rows += 1
                            if len(undefined_cases) < 50:
                                undefined_cases.append({'date': day, 'code': row['code'], **availability})
                        stream.write(json.dumps({'date': day, 'code': row['code'], 'payload': values,
                                                 'available_at': day+'T18:30:00+08:00'}, allow_nan=False)+'\n')
                    count += len(actual)
                    minimum = len(active) if minimum is None else min(minimum, len(active))
                    maximum = len(active) if maximum is None else max(maximum, len(active))
                    if index % 20 == 0 or index+1 == len(days):
                        progress({'phase': 'factor_cross_section', 'date': day, 'processed': index+1, 'total': len(days), 'rows': count})
            if any(digest(bundle/name) != checksum for name, checksum in inputs.items()):
                raise ValueError('计算期间输入发生变化，拒绝发布混合版本因子')
            temporary.replace(target)
        finally:
            connection.close()
    report = {'schema': 'annual-factor-run.v1', 'status': 'passed', 'verifiedAt': datetime.now(timezone.utc).isoformat(),
              'period': {'start': '2023-01-01', 'end': '2025-12-31'}, 'securities': len(stocks), 'sessions': len(days),
              'firstDate': days[0], 'lastDate': days[-1], 'rows': count, 'minMembers': minimum, 'maxMembers': maximum,
              'formula': version, 'sourceFileSha256': digest(script_path), 'inputSha256': inputs,
              'factorsSha256': digest(target), 'canRunBacktest': False}
    report.update(originalUndefinedRows=undefined_rows, originalUndefinedCases=undefined_cases,
                  undefinedFactorPolicy='仅连续20日零成交停牌导致的原公式NaN保留为null，按原始准入门槛拒绝入选；不补零、不缩池')
    atomic(output/'factor-run.json', report)
    meta['formula'] = version
    meta.setdefault('evidence', {})['factorWarmup'] = {'verified': True, 'source': 'pipeline/factor-run.json',
        'factorSha256': report['factorsSha256'], 'minHistoryRows': 126, 'crossSection': 'daily_point_in_time_all_a'}
    atomic(bundle/'meta.json', meta)
    return report
