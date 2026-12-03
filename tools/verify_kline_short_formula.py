"""独立运行既有Python原公式，供新增日线K线适配器逐值核验；不产生策略收益。"""
import ast
import bisect
import copy
import hashlib
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd


def reference(snapshot, script, day):
    tree = ast.parse(script)
    helpers = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in {'rank01', 'clip01'}]
    original = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'build_factor_table')
    start = next(i for i, node in enumerate(original.body) if isinstance(node, ast.Assign) and any(isinstance(child, ast.Attribute) and child.attr == 'sort_values' for child in ast.walk(node)))
    class NoFutureLabels(ast.NodeTransformer):
        def visit_For(self, node):
            if isinstance(node.target, ast.Name) and node.target.id == 'horizon':
                return None
            return self.generic_visit(node)
        def visit_Assign(self, node):
            if any(isinstance(target, ast.Name) and target.id == 'out' for target in node.targets):
                node.value = ast.parse("part[['date', 'code', 'close']].copy()", mode='eval').body
            return self.generic_visit(node)
    function = ast.FunctionDef(name='calculate', args=ast.arguments(posonlyargs=[], args=[ast.arg(arg='price'), ast.arg(arg='universe_by_date')], kwonlyargs=[], kw_defaults=[], defaults=[]), body=copy.deepcopy(original.body[start:]), decorator_list=[])
    module = ast.fix_missing_locations(ast.Module(body=helpers+[NoFutureLabels().visit(function)], type_ignores=[]))
    normalized = ast.unparse(module)
    if any(value in normalized for value in ['future_return', 'shift(-', 'get_price(', 'get_index_stocks(']):
        raise ValueError('Reference formula still contains future labels or network requests')
    namespace = {'np':np, 'pd':pd, 'MIN_CROSS_SECTION':80}
    exec(compile(module, 'existing_python_kline_formula', 'exec'), namespace)
    records = []
    codes = snapshot['factors'][day]['codes']
    for code in codes:
        stock = snapshot['stocks'][code]
        events = sorted([event for event in stock['adjustments'] if event['dividOperateDate'] <= day], key=lambda event:event['dividOperateDate'])
        dates = [event['dividOperateDate'] for event in events]
        def factor_at(date):
            ix = bisect.bisect_right(dates, date)-1
            return float(events[ix]['backAdjustFactor']) if ix >= 0 else 1.0
        anchor = factor_at(day)
        for row in stock['bars']:
            if row['date'] > day:
                continue
            ratio = factor_at(row['date'])/anchor
            record = {'date':pd.Timestamp(row['date']), 'code':code}
            for key in ['open','high','low','close','volume','amount']:
                value = 0.0 if row[key] == '' and key in ['volume','amount'] and row['tradestatus'] == '0' else float(row[key])
                record['money' if key == 'amount' else key] = value*ratio if key in ['open','high','low','close'] else value/ratio if key == 'volume' else value
            records.append(record)
    frame = namespace['calculate'](pd.DataFrame(records), {pd.Timestamp(day):set(codes)})
    return [{'code':row['code'], 'values':{key:float(row[key]) for key in ['kline_event_score','weighted_kline_score','emotion_coefficient_240d','trend_context','distribution_risk']}} for row in frame.to_dict(orient='records')]


if __name__ == '__main__':
    root = Path(__file__).resolve().parents[1]
    manifest = json.loads((root/'outputs/core-backtest/latest-snapshot.json').read_text(encoding='utf-8-sig'))
    snapshot = json.loads((root/'outputs/core-backtest/snapshots'/manifest['snapshotId']/'data.json').read_text(encoding='utf-8-sig'))
    source = root/'outputs/sources/joinquant/scripts/m_quant_emotion_weighted_kline_strategy_backtest.py'
    script = source.read_text(encoding='utf-8-sig')
    days = sys.argv[1:] or [snapshot['period']['start'],snapshot['period']['end']]
    print(json.dumps({'snapshotId':manifest['snapshotId'], 'sourceScriptSha256':hashlib.sha256(source.read_bytes()).hexdigest(), 'days':{day:reference(snapshot,script,day) for day in days}},ensure_ascii=False,allow_nan=False))
