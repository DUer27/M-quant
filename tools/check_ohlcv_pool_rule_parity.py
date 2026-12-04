"""使用真实冻结源数据，将新六组合的公式与原研究Python独立对照；不写正式结果库。"""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import numpy as np

from ohlcv_strategy_factors import BASE_FACTORS, RAW_COLUMNS, REGISTRY, ROOT, build_history, raw_features, ranked_features
from prepare_ohlcv_pool_backtests import load_core


def main():
    core, _ = load_core()
    registry = json.loads(REGISTRY.read_text(encoding='utf-8'))
    manifests = {row['id']: json.loads((ROOT / 'outputs/pool-backtest/inputs' / row['id'] / 'latest.json').read_text(encoding='utf-8')) for row in registry['strategies']}
    period = next(iter(manifests.values()))['period']
    start, end = period['start'], period['end']
    paths = {stock['security']: ROOT / 'outputs/pool-backtest/source-cache/ohlcv-turnover' / (start + '_' + end) / (stock['security'] + '.json') for stock in core['stocks'].values()}
    frame = build_history(core, paths, start, end)
    implementation = importlib.util.spec_from_file_location('original_akshare_ohlcv_formulas', ROOT / registry['source'])
    original = importlib.util.module_from_spec(implementation)
    implementation.loader.exec_module(original)
    reference = original.add_factor_columns(frame).set_index(['date', 'code'])
    new = raw_features(frame).set_index(['date', 'code'])
    raw_checked = 0
    for column in RAW_COLUMNS:
        mask = (new.index.get_level_values('date') >= start) & (new.index.get_level_values('date') <= end)
        np.testing.assert_allclose(new.loc[mask, column], reference.loc[new.index[mask], column], atol=1e-11, rtol=1e-10, equal_nan=True, err_msg=column)
        raw_checked += int(mask.sum())
    snapshots = ranked_features(new.reset_index(), core['memberships'], start, end)
    payloads = {spec['id']: json.loads((ROOT / 'outputs/pool-backtest/inputs' / spec['id'] / (manifests[spec['id']]['snapshotId'] + '.json')).read_text(encoding='utf-8')) for spec in registry['strategies']}
    audit = ROOT / 'outputs/audits/ohlcv-pool-backtests-20261204'
    runtime_reports = {spec['id']: json.loads((audit / (spec['id'] + '-report.json')).read_text(encoding='utf-8')) for spec in registry['strategies'] if (audit / (spec['id'] + '-report.json')).exists()}
    score_checked, selections_checked, runtime_checked, partial_dates = 0, 0, 0, []
    for date, record in snapshots.items():
        eligible = record['eligible']
        if record['excluded']:
            partial_dates.append({'date': date, 'excluded': record['excluded']})
        # 原公式在相同的合格截面重新排名，避免将原样本范围的差异误当公式差异。
        expected = reference.loc[(date, eligible['code'].tolist()), RAW_COLUMNS].copy()
        for factor, raw in zip(BASE_FACTORS, RAW_COLUMNS):
            expected[factor] = expected[raw].rank(pct=True, method='average')
        expected['volume'] = .32*expected[BASE_FACTORS[0]]+.28*expected[BASE_FACTORS[1]]+.20*expected[BASE_FACTORS[2]]+.12*expected[BASE_FACTORS[3]]-.18*expected[BASE_FACTORS[4]]
        expected['defensive'] = .42*expected[BASE_FACTORS[2]]+.22*expected[BASE_FACTORS[1]]+.18*expected[BASE_FACTORS[0]]+.08*expected[BASE_FACTORS[3]]-.15*expected[BASE_FACTORS[4]]
        expected['mean'] = .34*(1-expected[BASE_FACTORS[1]])+.26*(1-expected[BASE_FACTORS[0]])+.18*expected[BASE_FACTORS[2]]+.12*(1-expected[BASE_FACTORS[3]])+.10*(1-expected[BASE_FACTORS[4]])
        expected['anti'] = .38*(1-expected[BASE_FACTORS[4]])+.24*(1-expected[BASE_FACTORS[0]])+.18*(1-expected[BASE_FACTORS[1]])+.12*expected[BASE_FACTORS[2]]+.08*(1-expected[BASE_FACTORS[3]])
        expected['contraction'] = .30*expected[BASE_FACTORS[5]]+.28*expected[BASE_FACTORS[6]]+.18*expected[BASE_FACTORS[0]]+.12*expected[BASE_FACTORS[8]]+.10*expected[BASE_FACTORS[1]]-.18*expected[BASE_FACTORS[4]]
        expected['pullback'] = .30*expected[BASE_FACTORS[7]]+.22*expected[BASE_FACTORS[1]]+.18*expected[BASE_FACTORS[2]]+.14*expected[BASE_FACTORS[3]]+.10*expected[BASE_FACTORS[8]]-.16*expected[BASE_FACTORS[4]]
        for spec, expected_column in zip(registry['strategies'], ['volume', 'defensive', 'mean', 'anti', 'contraction', 'pullback']):
            payload = payloads[spec['id']]
            scores = []
            for row in payload['factorSnapshots'][date]['rows']:
                code = row['code']
                actual = spec['scoreOffset'] + sum(weight * row['values'][field] for field, weight in spec['factors'].items())
                wanted = float(expected.loc[(date, code), expected_column])
                if abs(actual-wanted)>1e-10:
                    raise AssertionError(f'{spec["id"]} {date} {code}: {actual} != {wanted}')
                scores.append((code, actual))
                score_checked += 1
            expected_selection = sorted([(code, float(expected.loc[(date, code), expected_column])) for code in eligible['code']], key=lambda item: (-round(item[1], 12), item[0]))[:10]
            actual_selection = sorted(scores, key=lambda item: (-round(item[1], 12), item[0]))[:10]
            if [row[0] for row in actual_selection] != [row[0] for row in expected_selection]:
                raise AssertionError(spec['id'] + '选股不同：' + date)
            selections_checked += 1
            runtime = next((signal for signal in runtime_reports.get(spec['id'], {}).get('signals', []) if signal['date'] == date), None)
            if runtime:
                if runtime['selectedCodes'] != [row[0] for row in expected_selection]:
                    raise AssertionError(spec['id'] + '实际worker选股与原公式不同：' + date + ' actual=' + str(runtime['selectedCodes']) + ' expected=' + str(expected_selection))
                for item in runtime['scores']:
                    if abs(item['score'] - float(expected.loc[(date, item['code']), expected_column])) > 1e-10:
                        raise AssertionError(spec['id'] + '实际worker得分不同：' + date)
                runtime_checked += 1
    report = {'status': 'passed', 'period': {'start': start, 'end': end}, 'rawFeatureValuesChecked': raw_checked, 'strategyScoresChecked': score_checked, 'selectionCrossSectionsChecked': selections_checked, 'actualWorkerSignalsChecked': runtime_checked, 'datesWithExplicitExclusions': partial_dates,
              'boundary': '同一沪深300合格历史截面的原公式对照，不等同于原AkShare样本业绩，也不消除供应商历史重建时点局限。'}
    output = ROOT / 'outputs/audits/ohlcv-pool-backtests-20261204'
    output.mkdir(parents=True, exist_ok=True)
    (output / 'native-rule-parity.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps(report, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
