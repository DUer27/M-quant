"""用原Python研究代码独立核对已执行报告的选股、得分和动态退出规则。

仅读冻结输入及报告，不取网络数据，不导入历史收益作为新业绩。
"""
from __future__ import annotations

import argparse
import ast
import hashlib
import json
import sys
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]


def read(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--reports', type=Path, default=ROOT / 'outputs/audits/pool-backtests-20261204')
    args = parser.parse_args()
    scripts = ROOT / 'outputs/sources/joinquant/scripts'
    sys.path.insert(0, str(scripts))
    import pandas as pd
    import m_quant_csi500_low_crowding_reversal_index_enhancement as v0
    import build_csi500_lcr_v1_candidate as v1
    import optimize_csi500_lcr_candidates as optimizer

    original = ROOT / 'outputs/position-stress/scripts/position_stress_lab.py'
    tree = ast.parse(original.read_text(encoding='utf-8'))
    function = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'dynamic_exit_reason')
    isolated = ast.Module(body=[ast.ImportFrom(module='__future__', names=[ast.alias(name='annotations')], level=0), function], type_ignores=[])
    namespace = {}
    exec(compile(ast.fix_missing_locations(isolated), str(original), 'exec'), namespace)
    native_exit = namespace['dynamic_exit_reason']
    settings = SimpleNamespace(hard_max_holding_days=60, max_holding_days=20, min_holding_days=1, base_holding_days=5, signal_buffer_n=80,
                               trend_extend_buffer_n=40, trend_extend_min_return=.03, stop_loss_pct=.08, take_profit_pct=.12,
                               trailing_stop_pct=.06, score_drop_pct=.30)
    results = []
    for version in ['v0', 'v1', 'v2', 'v2_1']:
        strategy_id = 'csi500_low_crowding_reversal_index_enhancement_' + version
        report = read(args.reports / (strategy_id + '-report.json'))
        directory = ROOT / 'outputs/pool-backtest/inputs' / strategy_id
        snapshot_id = report['provenance']['snapshotId']
        raw = (directory / (snapshot_id + '.json')).read_bytes()
        if hashlib.sha256(raw).hexdigest() != snapshot_id:
            raise ValueError('输入指纹不符')
        snapshot = json.loads(raw)
        if version in ['v0', 'v1']:
            checked_scores = 0
            for signal in report['signals']:
                factor = snapshot['factorSnapshots'][signal['date']]
                frame = pd.DataFrame([{**row['values'], 'code': row['code'], 'date': signal['date'],
                                       'market_cap_bucket': row['marketCapBucket'], 'market_regime': row['marketRegime']} for row in factor['rows']])
                held = {row['code'] for day in report['daily'] if day['date'] == signal['date'] for row in day['holdings']}
                count = report['config']['portfolio']['selectionCount']
                if version == 'v0':
                    gates = [{'factor_name': row['factor'], 'gate_passed': False} for row in v0.FACTOR_SPECS]
                    scored, _, _ = v0.build_strategy_score(frame, gates)
                    scored = scored[(scored['close'] > 0) & (scored['money'] > 0)]
                    picked = scored.sort_values(['lcr_enhancement_score', 'code'], ascending=[False, True]).head(count)
                else:
                    variant = replace(v1.V1_VARIANT, top_n=count)
                    scored = optimizer.score_table(frame, variant)
                    scored = v1.apply_allowed_layers(scored)
                    picked = optimizer.select_target(scored, variant, held)
                    scored = optimizer.apply_trade_filters(scored, variant)
                actual = {row['code']: row['score'] for row in signal['scores']}
                expected = dict(zip(scored['code'], scored['lcr_enhancement_score']))
                if set(actual) != set(expected) or any(abs(actual[code] - expected[code]) > 1e-12 for code in expected):
                    raise AssertionError(f'{version} {signal["date"]} 得分与原源码不一致')
                if set(picked['code']) != set(signal['selectedCodes']):
                    raise AssertionError(f'{version} {signal["date"]} 选股与原源码不一致；expected={sorted(picked["code"])}, actual={sorted(signal["selectedCodes"])}')
                checked_scores += len(actual)
            results.append({'id': strategy_id, 'selectionDays': len(report['signals']), 'factorScoresChecked': checked_scores, 'status': 'passed'})
        else:
            decisions = report.get('decisionAudit')
            if not decisions:
                raise AssertionError('缺少动态持仓上下文，不能独立核对退出函数')
            signals = {row['date']: row for row in report['signals']}
            checked = 0
            for decision in decisions:
                ranks = {row['code']: (index + 1, row['score']) for index, row in enumerate(signals[decision['date']]['scores'])}
                expected = {}
                for position in decision['positions']:
                    rank, score = ranks.get(position['code'], (None, None))
                    reason = native_exit({'entryPriceRaw': position['entryPrice'], 'entryScore': position['entryScore'], 'peakPrice': position['peakPrice']},
                                         decision['date'], decision['prices'][position['code']], score, rank, position['holdingDays'], settings, force_close=False)
                    if reason:
                        expected[position['code']] = reason
                    checked += 1
                if expected != decision['exitReasons']:
                    raise AssertionError(f'{version} {decision["date"]} 动态退出原因与原源码不一致：{expected} != {decision["exitReasons"]}')
            results.append({'id': strategy_id, 'decisionDays': len(decisions), 'positionDecisionsChecked': checked, 'status': 'passed'})
    output = {'scope': 'native_python_formula_parity_on_actual_execution', 'results': results,
              'notes': ['v0固定原六因子权重，不使用全样本未来收益门禁重选因子；v1使用原开放分层/流动性/市值配额/Buffer规则。',
                        '动态路线核对相同实际持仓上下文下的原退出函数；执行统一采用收盘后信号、次开撮合、期末按市值保留。',
                        '这项核对不消除v2事后名单偏差，也不证明v2.1切片间每天的成分完整。']}
    (args.reports / 'native-rule-parity.json').write_text(json.dumps(output, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps(output, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
