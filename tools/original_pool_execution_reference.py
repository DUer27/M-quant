"""只抽取并执行原策略排序/选股函数供合成回归使用；不加载聚宽、不采集、不回测账户。"""
import ast
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]


def reference(request):
    source = ROOT / request['source']
    tree = ast.parse(source.read_text(encoding='utf-8-sig'))
    functions = {'rank01', 'score_strategy', 'select_candidates', 'select_with_buffer', 'position_scale'}
    constants = {'FACTOR_WEIGHTS', 'TOP_N', 'BUFFER_N', 'BUY_RANK_CUTOFF', 'SCORE_COL',
                 'LOW_VOL_POSITION', 'MEDIUM_VOL_POSITION', 'HIGH_VOL_POSITION'}
    nodes = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in functions
             or isinstance(node, ast.Assign) and any(isinstance(name, ast.Name) and name.id in constants for name in node.targets)]
    namespace = {'np': np, 'pd': pd}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), 'exec'), namespace)
    frame = pd.DataFrame([{'date': '2023-01-04', 'code': row['code'], 'market_regime': row.get('marketRegime'), **row['values']} for row in request['rows']])
    if 'select_with_buffer' in namespace:
        chosen = namespace['select_with_buffer'](frame, set(request['held']))
        return {'selected': chosen.code.tolist(), 'positionScale': namespace['position_scale'](frame)}
    chosen, _ = namespace['select_candidates'](frame)
    return {'selected': chosen.code.tolist(), 'chosenScores': dict(zip(chosen.code, chosen.strategy_score))}


if __name__ == '__main__':
    print(json.dumps(reference(json.load(sys.stdin)), allow_nan=False))
