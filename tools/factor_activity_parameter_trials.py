"""Fixed, chronological parameter trials for the existing research simulator.

This runner deliberately does not change saved application configuration. Its
last 80 market days are processed only after one development winner is fixed.
All historical data were previously viewable, so that tail is an audit slice,
not a claim of untouched prospective validation.
"""
from __future__ import annotations

import argparse
from copy import deepcopy
from datetime import datetime, timezone
import hashlib
import json
import math
from pathlib import Path
import sys
import time
from urllib.request import urlopen

import numpy as np
import pandas as pd

import factor_activity_engine as engine
import factor_activity_simulation as simulation_engine
import factor_strategy_evidence as strategy_evidence_engine
from factor_strategy_evidence import evaluate_strategy

_LOADED_ENGINE_HASH = hashlib.sha256(Path(engine.__file__).read_bytes()).hexdigest()
_LOADED_SIMULATION_HASH = hashlib.sha256(Path(simulation_engine.__file__).read_bytes()).hexdigest()
_LOADED_EVIDENCE_HASH = hashlib.sha256(Path(strategy_evidence_engine.__file__).read_bytes()).hexdigest()


def _finite(value):
    return isinstance(value, (int, float, np.integer, np.floating)) and not isinstance(value, (bool, np.bool_)) and math.isfinite(float(value))


def _date(value):
    return pd.Timestamp(value).strftime('%Y-%m-%d')


def _sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def _parts(values, count=3):
    q, remainder = divmod(len(values), count)
    result, cursor = [], 0
    for index in range(count):
        size = q + (index < remainder)
        result.append(values[cursor:cursor + size])
        cursor += size
    return result


def build_candidates(base_config):
    candidates = []
    for top_n in (5, 10, 20):
        for reduce_at, exit_at in ((.03, .06), (.04, .08), (.06, .09)):
            config = deepcopy(base_config)
            parameters = {'topN': top_n, 'riskReduceAt': reduce_at, 'riskExitAt': exit_at}
            config['simulation'].update(parameters)
            candidates.append({'id': f'p{len(candidates) + 1:02d}', 'parameters': parameters, 'config': config})
    return candidates


def split_evaluation_calendar(calendar, evaluation_start, tail_periods=80):
    days = [_date(day) for day in pd.DatetimeIndex(calendar) if pd.Timestamp(day) >= pd.Timestamp(evaluation_start)]
    # Each development segment must contain at least twenty actual market days.
    if len(days) < tail_periods + 60:
        raise ValueError('至少需要80个末段复核日和三个各20日的开发分段。')
    development, tail = days[:-tail_periods], days[-tail_periods:]
    segments = [{'id': index + 1, 'start': part[0], 'end': part[-1], 'periods': len(part), 'dates': part}
                for index, part in enumerate(_parts(development))]
    return {'evaluationStart': days[0], 'developmentEnd': development[-1], 'tailStart': tail[0],
            'tailEnd': tail[-1], 'developmentPeriods': len(development), 'tailPeriods': len(tail),
            'developmentDates': development, 'tailDates': tail, 'segments': segments}


class FrozenSource:
    def __init__(self, frame, calendar, data):
        self.frame = frame.copy(deep=True)
        self.calendar = pd.DatetimeIndex(calendar).copy()
        self.data = deepcopy(data)

    def load(self, _root, config):
        frame = self.frame
        if config.get('asOf'):
            frame = frame.loc[frame['date'] <= pd.Timestamp(config['asOf'])]
        frame = frame.copy(deep=True)
        if frame.empty:
            raise ValueError('冻结行情在截止日前为空。')
        calendar = self.calendar[(self.calendar >= frame['date'].min()) & (self.calendar <= frame['date'].max())].copy()
        data = deepcopy(self.data)
        data.update(firstDate=_date(frame['date'].min()), lastDate=_date(frame['date'].max()),
                    rows=int(len(frame)), assets=int(frame['code'].nunique()))
        return frame, calendar, data


def _prepare(frozen, config):
    frame, calendar, data = frozen.load(None, config)
    fields = engine._aligned_fields(frame, calendar)
    exposures = engine._factor_exposures(fields, config)
    labels = engine._forward_labels(fields, engine.HORIZON)
    ics = {factor['id']: engine._rank_ic(exposures[factor['id']], labels, config['minCrossSection'])
           for factor in config['factors']}
    training, selections, base = engine._training_selection(exposures, ics, calendar, config)
    decisions, weights, _ = engine._weekly_replay(ics, base, config, calendar, training['holdoutStart'])
    if training['labelEnd'] is not None and training['holdoutStart'] is not None:
        weights = {training['labelEnd']: dict(base), **weights}
    return {'frame': frame, 'calendar': calendar, 'data': data, 'exposures': exposures,
            'training': training, 'selections': selections, 'base': base, 'weights': weights,
            'factorDecisions': decisions}


def _simulate(prepared, config):
    simulation = engine._simulation(prepared['frame'], prepared['exposures'], prepared['weights'],
                                    prepared['base'], config, prepared['calendar'], prepared['training']['holdoutStart'])
    group = next((value for value in simulation['groups'] if value['id'] == 'D'), None)
    if group is None:
        raise ValueError('本轮未生成D组研究账本。')
    return group


def _period_metrics(rows, starting_nav, ledger):
    values = [float(row['nav']) for row in rows]
    high, drawdown = float(starting_nav), 0.
    for nav in values:
        high = max(high, nav)
        drawdown = max(drawdown, 1 - nav / high)
    start, end = rows[0]['date'], rows[-1]['date']
    traded_dates = {item.get('date') for item in ledger if start <= (item.get('date') or '') <= end}
    active = sum(float(row['exposure']) > 1e-12 or row['date'] in traded_dates for row in rows)
    return {'start': start, 'end': end, 'periods': len(rows), 'startingNav': float(starting_nav),
            'finalNav': values[-1], 'totalReturn': values[-1] / starting_nav - 1,
            'maxDrawdown': drawdown, 'averageExposure': float(np.mean([row['exposure'] for row in rows])),
            'activeDays': int(active), 'tradeCount': sum(start <= (item.get('date') or '') <= end for item in ledger)}


def summarize_development(group, expected_dates, initial_capital):
    rows = group.get('curve') or []
    metrics = group.get('metrics') or {}
    ledger = group.get('ledger') or []
    reasons = []
    # Recompute from current raw curve and fills. An attached strategyEvidence
    # snapshot or declared complete flags cannot substitute for this audit.
    audit = evaluate_strategy(group)
    audit_ok = audit.get('status') in ('active', 'inactive', 'cash_only', 'paused')
    if not audit_ok:
        reasons.append('策略资金与逐笔账本核验未通过')
    capital_matches = _finite(metrics.get('initialCapital')) and _finite(initial_capital) and math.isclose(
        metrics['initialCapital'], initial_capital, rel_tol=1e-12, abs_tol=1e-8)
    if not capital_matches:
        reasons.append('汇总初始资金与试验固定资金不一致')
    complete = (bool(rows) and group.get('status') == 'ok' and metrics.get('valuationComplete') is True
                and audit_ok and capital_matches
                and [row.get('date') for row in rows] == list(expected_dates)
                and all(_finite(row.get('nav')) and row['nav'] > 0 and _finite(row.get('exposure')) for row in rows))
    ledger_complete = group.get('ledgerComplete') is True and audit_ok
    if not complete:
        reasons.append('估值或连续市场日期不完整')
    if not ledger_complete:
        reasons.append('账本未声明完整')
    summary = {'status': 'complete' if complete else 'incomplete_data', 'valuationComplete': complete,
               'ledgerComplete': ledger_complete, 'totalReturn': None, 'maxDrawdown': None,
               'averageExposure': None, 'activeDays': 0, 'tradeCount': len(ledger), 'segments': [],
               'auditStatus': audit.get('status', 'insufficient_data'),
               'auditReasons': audit.get('reasons', [])}
    if complete and rows:
        summary.update(_period_metrics(rows, initial_capital, ledger))
        previous_nav = initial_capital
        for index, part in enumerate(_parts(rows)):
            if not part:
                reasons.append('开发分段为空')
                break
            summary['segments'].append({'id': index + 1, **_period_metrics(part, previous_nav, ledger)})
            previous_nav = part[-1]['nav']
        if summary['maxDrawdown'] >= .1 or metrics.get('riskBudgetBreached') is True:
            reasons.append('穿透10%回撤设计预算')
        if summary['averageExposure'] < .1:
            reasons.append('开发段平均仓位不足10%')
        if summary['activeDays'] < 20:
            reasons.append('有持仓或交易的活跃日不足20日')
    summary.update(eligible=not reasons, rejectionReasons=reasons,
                   riskBudgetBreached=metrics.get('riskBudgetBreached') is True,
                   riskRecoveryStatus=(group.get('riskRecovery') or {}).get('status'),
                   requiresReview=group.get('requiresReview') is True,
                   totalCosts=metrics.get('totalCosts'), totalFees=metrics.get('totalFees'),
                   blockedOrderCount=metrics.get('blockedOrderCount'))
    return summary


def select_candidate(candidates):
    eligible = [candidate for candidate in candidates if candidate['development'].get('eligible') is True]
    if not eligible:
        return {'status': 'no_eligible_candidate', 'selectedId': None,
                'reason': '9组参数均未达到预先冻结的资格门槛；保留原配置，不用末段挑选补救方案。'}
    def score(candidate):
        dev = candidate['development']
        segment_returns = [segment['totalReturn'] for segment in dev['segments']]
        return (-sum(value > 0 for value in segment_returns), -min(segment_returns),
                -dev['totalReturn'], dev['maxDrawdown'], candidate['id'])
    winner = sorted(eligible, key=score)[0]
    return {'status': 'selected', 'selectedId': winner['id'],
            'reason': '按正收益分段数、最差分段收益、全开发段净收益、较低回撤及固定编号顺序选定；未查看末段收益。'}


def _write_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.tmp')
    temporary.write_text(json.dumps(engine._json_safe(value), ensure_ascii=False, indent=2, allow_nan=False) + '\n', encoding='utf-8')
    temporary.replace(path)


def run_trials(project_root, config_wrapper, output_path, *, expected_source=None):
    root = Path(project_root).resolve()
    base_config = engine.validated_config(config_wrapper['config'])
    if base_config['simulation']['initialCapital'] is None:
        raise ValueError('参数试验须先配置明确的模拟资金。')
    frame, calendar, data = engine._load_source(root, base_config)
    frozen = FrozenSource(frame, calendar, data)
    source_path = root / data['path']
    calendar_path = root / 'outputs/live-market-data/calendar.json'
    source_hash, calendar_hash = _sha(source_path), _sha(calendar_path)
    if expected_source is not None:
        same_input = (data['path'] == expected_source.get('sourcePath')
                      and source_hash == expected_source.get('sourceHash')
                      and calendar_hash == expected_source.get('calendarHash')
                      and base_config == expected_source.get('baseConfig'))
        if not same_input:
            raise ValueError('重新核账须保持原始行情、日历及基线配置；当前来源已变化，未新增试验。')
    enabled = [factor for factor in base_config['factors'] if factor['enabled']]
    evaluation_position = max(factor['lookback'] for factor in enabled) + base_config['trainPeriods'] + engine.MAX_HORIZON
    if evaluation_position >= len(calendar):
        raise ValueError('训练及最长标签成熟后没有可评价区间。')
    split = split_evaluation_calendar(calendar, calendar[evaluation_position])
    candidates = build_candidates(base_config)
    development_config = deepcopy(base_config)
    development_config['asOf'] = split['developmentEnd']
    prepared = _prepare(frozen, development_config)
    baseline = next((candidate['id'] for candidate in candidates
                     if candidate['parameters'] == {key: base_config['simulation'][key] for key in ('topN', 'riskReduceAt', 'riskExitAt')}), None)
    report = {
        'schemaVersion': 'factor-activity-parameter-trials.v1',
        'generatedAt': datetime.now(timezone.utc).isoformat(), 'asOf': data['lastDate'],
        'sourcePath': data['path'], 'sourceHash': source_hash, 'calendarHash': calendar_hash,
        'engineHash': _LOADED_ENGINE_HASH,
        'simulationHash': _LOADED_SIMULATION_HASH,
        'evidenceHash': _LOADED_EVIDENCE_HASH,
        'baseConfig': base_config, 'configRevision': config_wrapper.get('revision'),
        'data': data, 'training': prepared['training'], 'factorEligibility': prepared['selections'],
        'protocol': {'candidateCount': 9, 'comparisonGroup': 'D', 'tailPeriods': 80,
                     'topN': [5, 10, 20], 'riskThresholdPairs': [[.03, .06], [.04, .08], [.06, .09]],
                     'minimumAverageExposure': .1, 'minimumActiveDays': 20, 'maximumDrawdownExclusive': .1,
                     'selectionRule': ['positiveSegmentCount', 'worstSegmentReturn', 'developmentNetReturn', 'lowerDrawdown', 'candidateId'],
                     'historyPreviouslyViewed': True, 'tailRole': '末段复核；历史已查看，不宣称全新独立最终检验',
                     'frozen': ['factor directions', 'training admission', 'trainPeriods', 'horizon', 'purge', 'capital', 'costs', 'riskBudget'],
                     'futureSuccessProbability': None, 'liveTrading': False},
        'split': {key: value for key, value in split.items() if key not in ('developmentDates', 'tailDates')},
        'baselineCandidateId': baseline, 'candidates': [], 'selection': None, 'selectedReview': None,
        'applied': False, 'savedConfigChanged': False,
        'warnings': ['候选通过门槛不代表未来盈利；本轮为预先列明的9次历史参数探索。',
                     '不放松训练门槛、不反转方向、不降低成本、不重置净值高水位。',
                     '因子研究基于当前跟踪池和回溯复权数据，仍有股票池选择及事后复权偏差。'],
    }
    artifact_folder = Path(output_path).with_suffix('')
    artifact_folder.mkdir(parents=True, exist_ok=True)
    for candidate in candidates:
        start = time.monotonic()
        config = deepcopy(candidate['config'])
        config['asOf'] = split['developmentEnd']
        group = _simulate(prepared, config)
        summary = summarize_development(group, split['developmentDates'], base_config['simulation']['initialCapital'])
        artifact = artifact_folder / f"{candidate['id']}-development.json"
        _write_json(artifact, {'sourceHash': source_hash, 'calendarHash': calendar_hash,
                               'config': config, 'training': prepared['training'], 'group': group})
        report['candidates'].append({**candidate, 'development': summary,
                                     'developmentArtifact': str(artifact.relative_to(root)),
                                     'seconds': round(time.monotonic() - start, 3)})
        print(json.dumps({'candidate': candidate['id'], 'eligible': summary['eligible'],
                          'netReturn': summary['totalReturn'], 'maxDrawdown': summary['maxDrawdown'],
                          'averageExposure': summary['averageExposure'], 'activeDays': summary['activeDays'],
                          'reasons': summary['rejectionReasons']}, ensure_ascii=False), flush=True)
    baseline_development = next((candidate['development'] for candidate in report['candidates']
                                 if candidate['id'] == baseline), None)
    if baseline_development:
        for candidate in report['candidates']:
            development = candidate['development']
            candidate['vsBaseline'] = {
                key + 'Delta': development[key] - baseline_development[key]
                if _finite(development.get(key)) and _finite(baseline_development.get(key)) else None
                for key in ('totalReturn', 'maxDrawdown', 'averageExposure', 'activeDays', 'totalCosts')}
    report['selection'] = select_candidate(report['candidates'])
    # Freeze the decision on disk before any chosen candidate sees tail returns.
    _write_json(artifact_folder / 'selection-before-tail.json', report)
    if report['selection']['selectedId'] is not None:
        selected = next(candidate for candidate in report['candidates'] if candidate['id'] == report['selection']['selectedId'])
        config = selected['config']
        full_prepared = _prepare(frozen, config)
        group = _simulate(full_prepared, config)
        full_dates = split['developmentDates'] + split['tailDates']
        full_summary = summarize_development(group, full_dates, base_config['simulation']['initialCapital'])
        curve = group.get('curve') or []
        rows = [row for row in curve if row['date'] >= split['tailStart']]
        preceding = [row for row in curve if row['date'] < split['tailStart']]
        tail = None
        if full_summary['valuationComplete'] and rows and preceding:
            tail = _period_metrics(rows, preceding[-1]['nav'], group.get('ledger') or [])
        report['selectedReview'] = {'candidateId': selected['id'], 'full': full_summary, 'tail': tail,
                                    'role': report['protocol']['tailRole'],
                                    'tailUsedForSelection': False,
                                    'requiresNewForwardValidation': True}
        artifact = artifact_folder / f"{selected['id']}-selected-full.json"
        _write_json(artifact, {'sourceHash': source_hash, 'calendarHash': calendar_hash,
                               'config': config, 'training': full_prepared['training'], 'group': group})
        report['selectedReview']['artifact'] = str(artifact.relative_to(root))
    # A refreshed market source does not change the frozen result; consumers can
    # mark it stale by comparing these exact byte hashes with current files.
    _write_json(output_path, report)
    _write_json(root / 'outputs/live-market-data/factor-activity/parameter-trials-latest.json', report)
    markdown_path = Path(output_path).with_suffix('.md')
    lines = ['# 固定规则参数试验', '', f"行情截止：{report['asOf']}；配置版本：{report['configRevision']}。",
             f"当前配置对应基线候选：{report['baselineCandidateId']}。所有候选都保留原方向、门禁、费用和资金。",
             f"开发区间：{split['evaluationStart']} 至 {split['developmentEnd']}；末段复核：{split['tailStart']} 至 {split['tailEnd']}。",
             '', '训练方向、准入、费用、资金、10日预测和10%风险预算保持固定；以下仅比较D组。', '',
             '|候选|持仓数|减仓/退出|开发净收益|最大回撤|平均仓位|活跃日|合格|原因|',
             '|---|---:|---|---:|---:|---:|---:|---|---|']
    pct = lambda value: '不可用' if value is None else f'{value:.2%}'
    for candidate in report['candidates']:
        p, d = candidate['parameters'], candidate['development']
        lines.append(f"|{candidate['id']}|{p['topN']}|{pct(p['riskReduceAt'])}/{pct(p['riskExitAt'])}|{pct(d['totalReturn'])}|{pct(d['maxDrawdown'])}|{pct(d['averageExposure'])}|{d['activeDays']}|{'是' if d['eligible'] else '否'}|{'；'.join(d['rejectionReasons']) or '符合开发门槛'}|")
    lines += ['', f"选择结果：{report['selection']['status']}；{report['selection']['reason']}",
              '', '未修改用户已保存配置。历史频率和参数探索不等于经过校准的未来成功概率。']
    if report['selectedReview']:
        tail = report['selectedReview']['tail']
        lines += ['', f"已固定候选 {report['selectedReview']['candidateId']} 的末段复核：净收益{pct(tail['totalReturn']) if tail else '不可用'}；不据此换选另一候选。"]
    markdown_path.write_text('\n'.join(lines) + '\n', encoding='utf-8')
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project-root', type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument('--output', type=Path)
    arguments = parser.parse_args()
    root = arguments.project_root.resolve()
    output = arguments.output or root / 'outputs/live-market-data/factor-activity-work/parameter-trials-20261130.json'
    with urlopen('http://127.0.0.1:5555/factor-activity-api/config', timeout=15) as response:
        config_wrapper = json.load(response)
    report = run_trials(root, config_wrapper, output)
    print(json.dumps({'output': str(output), 'selection': report['selection'], 'selectedReview': report['selectedReview']}, ensure_ascii=False))


if __name__ == '__main__':
    main()
