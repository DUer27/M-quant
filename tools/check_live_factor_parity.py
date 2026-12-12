"""离线独立对照：输入由调用方明确标注，不联网、不产生订单或绩效。"""
import ast
import hashlib
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd
from ohlcv_strategy_factors import raw_features, BASE_FACTORS, RAW_COLUMNS

ROOT = Path(__file__).resolve().parents[1]


def reference(payload):
    source = (ROOT / 'outputs/core-backtest/preparation/formula/factor-formula.py').read_text(encoding='utf-8')
    normalized = ast.unparse(ast.parse(source))
    expected = '54ca6046567a40ad03179f030fb4fcfea17c1fada565af89917eb886d473f4b4'
    if hashlib.sha256(normalized.encode()).hexdigest() != expected:
        raise ValueError('独立原公式版本与首版登记版本不一致')
    namespace = {'pd': pd, 'np': np, 'MIN_CROSS_SECTION': 3}
    exec(compile(normalized, 'verified_project_factor_reference', 'exec'), namespace)
    records = []
    for code, history in payload['histories'].items():
        for row in history:
            records.append({**row, 'code': code, 'money': row['amount'], 'turnover': payload['turnover'][code]})
    frame = pd.DataFrame(records)
    frame['date'] = pd.to_datetime(frame['date'])
    day = pd.Timestamp(payload['sessionDate'])
    core = namespace['calculate_original_factors'](frame, {day: set(payload['histories'])})
    core_fields = ['trend_alignment', 'volume_price_confirmation', 'technical_composite', 'crowding_risk', 'volume_price_divergence_risk', 'trend_extension_risk', 'kline_event_score']
    features = raw_features(frame)
    latest = features[features['date'] == day].copy()
    for target, raw in zip(BASE_FACTORS, RAW_COLUMNS):
        latest[target] = latest[raw].rank(pct=True, method='average')
    if not np.isfinite(core[core_fields].to_numpy()).all() or not np.isfinite(latest[BASE_FACTORS].to_numpy()).all():
        raise ValueError('独立对照输入存在原公式无定义值')
    return {'core': {row['code']: {key: float(row[key]) for key in core_fields} for row in core.to_dict('records')},
            'ohlcv': {row['code']: {key: float(row[key]) for key in BASE_FACTORS} for row in latest.to_dict('records')},
            'scope': '自选池盘中数学对照；只比较原表达式，不代表原策略股票池或时序一致'}


if __name__ == '__main__':
    print(json.dumps(reference(json.load(sys.stdin)), ensure_ascii=False, allow_nan=False))
