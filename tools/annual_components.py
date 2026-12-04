"""年度三组件入口：复用原公式、SQLite快照和指数适配器，不绕过数据准入。"""
import argparse
import json
import shutil
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

from annual_benchmark import collect
from annual_factor_batch import adjusted_price_frame, validate_against_existing
from annual_factor_runner import INPUTS, run_factors, stream_formula
from core_backtest_factors import FACTOR_NAMES
from prepare_long_backtest import ROOT, REQUIRED, atomic, build_bundle, digest, read


def validate_formula(root, output):
    """用现有真实核心快照对照逐日原公式，不能把此验证冒充全A重算。"""
    output.mkdir(parents=True, exist_ok=True)
    reference = validate_against_existing(root, output/'batch-validation')
    manifest = read(root/'outputs/core-backtest/latest-snapshot.json')
    data = read(root/'outputs/core-backtest/snapshots'/manifest['snapshotId']/'data.json')
    source = root/'outputs/core-backtest/preparation/formula/original-script.py'
    prepare, compute, version = stream_formula(output/'stream-formula', source.read_text(encoding='utf-8-sig'))
    days = ['2026-11-02', '2026-11-13', '2026-11-27']
    # 参考算法的股票过滤沿用原来的真实快照，而不是改变为年度126日规则。
    from core_backtest_factors import factor_schedule
    expected, _ = factor_schedule(data['stocks'], data['memberships'], data['calendar'], days,
                                  output/'stream-reference', source_script=source.read_text(encoding='utf-8-sig'))
    histories, cross = {}, {day: [] for day in days}
    for code, stock in data['stocks'].items():
        frame = adjusted_price_frame({code: stock}, days[-1])
        histories[code] = frame[['date', 'raw_close', 'raw_volume', 'adjustment_factor']]
        features = prepare(frame)
        for day in days:
            cross[day].append(features[features['date'] == pd.Timestamp(day)])
    maximum, changed, compared = 0., 0, 0
    for day in days:
        frame = pd.concat(cross[day], ignore_index=True)
        eligible = set(expected[day]['codes'])
        actual = compute(frame, {pd.Timestamp(day): eligible}, histories).set_index('code')
        if set(actual.index) != eligible or not np.isfinite(actual[FACTOR_NAMES].to_numpy()).all():
            raise ValueError('流式因子公式等价性验证的证券或有限值不符')
        for row in expected[day]['rows']:
            for key in FACTOR_NAMES:
                difference = abs(float(actual.loc[row['code'], key])-row['values'][key])
                maximum = max(maximum, difference)
                changed += difference > 1e-8
                compared += 1
    result = {'schema': 'annual-component-formula-validation.v1',
              'status': 'passed' if not changed and not reference['changedValuesAbove1e8'] else 'failed',
              'verifiedAt': datetime.now(timezone.utc).isoformat(), 'maximumDifference': maximum,
              'changedValuesAbove1e8': changed, 'comparedValues': compared, 'sampleDates': days,
              'sourceSnapshotId': manifest['snapshotId'], 'sourceScriptSha256': digest(source),
              'batchMaximumDifference': reference['maximumDifference'], 'formula': version,
              'scope': '真实核心样本的原公式等价性验证；不是全A2023—2025重算结果'}
    atomic(output/'formula-validation.json', result)
    if result['status'] != 'passed':
        raise ValueError('原公式等价性验证未通过，停止年度计算')
    return result


def freeze(bundle, output, base, source=None):
    factor = read(base/'factor-run.json', {})
    benchmark = read(base/'benchmark-verification.json', {})
    if factor.get('status') != 'passed' or benchmark.get('status') != 'passed':
        raise ValueError('全A实际因子重算与完整基准核验必须都通过后才能冻结')
    version = factor.get('formula', {})
    if version.get('componentSha256') != digest(Path(__file__).with_name('annual_factor_runner.py')):
        raise ValueError('因子执行器版本发生变化，需要重新验证和计算')
    for name in ('annual_factor_batch.py', 'core_backtest_factors.py'):
        if version.get('dependenciesSha256', {}).get(name) != digest(Path(__file__).with_name(name)):
            raise ValueError('因子依赖版本发生变化，需要重新验证和计算')
    source = source or ROOT/'outputs/core-backtest/preparation/formula/original-script.py'
    validation = read(base/'component-validation/formula-validation.json', {})
    if (validation.get('status') != 'passed' or factor.get('sourceFileSha256') != digest(source)
            or validation.get('sourceScriptSha256') != factor.get('sourceFileSha256')
            or validation.get('formula', {}).get('streamExecutionSha256') != version.get('streamExecutionSha256')):
        raise ValueError('冻结所用原公式与等价性验证结果不一致')
    if any(digest(bundle/name) != checksum for name, checksum in factor['inputSha256'].items() if name != 'meta.json'):
        raise ValueError('因子输入在计算后变化，需要重新计算')
    if digest(bundle/'factors.jsonl') != factor['factorsSha256'] or digest(bundle/'benchmark.jsonl') != benchmark['sha256']:
        raise ValueError('因子或基准文件与验收报告哈希不一致')
    meta = read(bundle/'meta.json')
    if meta.get('formula') != factor.get('formula'):
        raise ValueError('快照公式版本与实际因子结果不一致')
    result = build_bundle(bundle, output)
    atomic(base/'snapshot-component.json', result)
    return result


def _run(root=ROOT, action='run', fetch=False, bundle=None):
    output = root/'outputs/long-backtest'
    base = output/'pipeline'
    bundle = bundle or output/'bundle'
    previous = read(base/'components-status.json', {})
    report = {'schema': 'annual-components-status.v1', 'updatedAt': datetime.now(timezone.utc).isoformat(),
              'requestedRange': {'start': '2023-01-01', 'end': '2025-12-31'},
              'universe': 'historical_all_a', 'canRunBacktest': False,
              'implementations': {'factors': 'annual_factor_batch + pandas + SQLite流式适配',
                                  'snapshot': 'prepare_long_backtest.build_bundle + SQLite + SHA-256',
                                  'benchmark': '项目腾讯raw适配器 + 已安装AKShare新浪解码器 + 逐日双源核验'},
              'components': {} if action == 'run' else previous.get('components', {}), 'blockers': []}
    coverage = read(base/'status-coverage.json', {})
    report['upstreamCounts'] = coverage.get('counts', {})
    master = read(base/'security-master.json', {})
    report['targetStocks'] = len(master.get('targetCodes', []))
    source = root/'outputs/core-backtest/preparation/formula/original-script.py'
    def record(name, callback):
        report['components'][name] = {'status': 'running'}
        report['updatedAt'] = datetime.now(timezone.utc).isoformat()
        atomic(base/'components-status.json', report)
        try:
            result = callback()
            report['components'][name] = result
            if result.get('status') in ('failed', 'blocked'):
                report['blockers'].append({'component': name, 'message': '组件核验未通过，详见报告'})
            return result
        except (OSError, ValueError, KeyError, sqlite3.Error) as error:
            report['components'][name] = {'status': 'blocked', 'error': str(error)}
            report['blockers'].append({'component': name, 'message': str(error)})
            return None
        finally:
            atomic(base/'components-status.json', report)
    if action in ('run', 'benchmark'):
        benchmark = record('benchmark', lambda: collect(root, fetch))
        if benchmark and benchmark['status'] == 'passed' and (bundle/'meta.json').exists():
            shutil.copy2(root/benchmark['output'], bundle/'benchmark.jsonl')
            meta = read(bundle/'meta.json')
            meta.setdefault('evidence', {})['benchmark'] = {'verified': True,
                'source': 'pipeline/benchmark-verification.json', 'benchmarkId': '000300.XSHG',
                'returnType': 'price', 'sha256': benchmark['sha256']}
            atomic(bundle/'meta.json', meta)
    if action in ('run', 'factors'):
        validation = record('formulaValidation', lambda: validate_formula(root, base/'component-validation'))
        if validation and validation['status'] == 'passed':
            if not master.get('complete') or not master.get('symbolEffectiveDatesComplete') or not master.get('targetCodes'):
                record('factors', lambda: (_ for _ in ()).throw(ValueError('必须先取得已验收的完整历史全A证券主表')))
            else:
                record('factors', lambda: run_factors(bundle, base, source, master['targetCodes'],
                    expected_calendar=read(root/'outputs/live-market-data/history-backfill/calendar.json')['dates'],
                    progress=lambda p: atomic(base/'factor-progress.json', {**p, 'updatedAt': datetime.now(timezone.utc).isoformat()})))
    if action in ('run', 'freeze'):
        if action == 'run' and report['components'].get('factors', {}).get('status') != 'passed':
            record('snapshot', lambda: (_ for _ in ()).throw(ValueError('本次全A实际因子重算未通过，快照保持阻断')))
        else:
            record('snapshot', lambda: freeze(bundle, output, base, source))
    missing = [name for name in INPUTS if not (bundle/name).exists()]
    report['missingBundleInputs'] = missing
    if missing:
        report['blockers'].append({'component': 'upstream', 'message': '第二阶段标准输入尚未装配', 'files': missing})
    for name, result in report['components'].items():
        if result.get('status') in ('failed', 'blocked') and not any(b['component'] == name for b in report['blockers']):
            report['blockers'].append({'component': name, 'message': result.get('error', '组件核验尚未通过')})
    complete = (all(report['components'].get(name, {}).get('status') == 'passed'
                    for name in ('benchmark', 'formulaValidation', 'factors'))
                and report['components'].get('snapshot', {}).get('status') == 'awaiting_engine_audit')
    report['status'] = 'blocked' if report['blockers'] else 'awaiting_engine_audit' if complete else 'partial'
    report['updatedAt'] = datetime.now(timezone.utc).isoformat()
    atomic(base/'components-status.json', report)
    return report


@contextmanager
def component_lock(base):
    """操作系统释放SQLite写锁，进程退出后不会留下无法恢复的任务锁。"""
    base.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(base/'component-execution.sqlite', timeout=0)
    try:
        try:
            connection.execute('CREATE TABLE IF NOT EXISTS execution_lock(id INTEGER PRIMARY KEY)')
            connection.commit()
            connection.execute('BEGIN IMMEDIATE')
        except sqlite3.OperationalError as error:
            raise ValueError('已有三组件任务运行中，请等待当前任务完成') from error
        yield
    finally:
        connection.rollback()
        connection.close()


def run(root=ROOT, action='run', fetch=False, bundle=None):
    with component_lock(root/'outputs/long-backtest/pipeline'):
        return _run(root, action, fetch, bundle)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project-root', type=Path, default=ROOT)
    parser.add_argument('--action', choices=['run', 'check', 'benchmark', 'factors', 'freeze'], default='run')
    parser.add_argument('--bundle', type=Path)
    parser.add_argument('--fetch', action='store_true', help='仅采集未缓存的公开沪深300指数；不访问BaoStock或被禁用的SSE静态域名')
    args = parser.parse_args()
    result = run(args.project_root, args.action, args.fetch, args.bundle)
    print(json.dumps({'status': result['status'], 'components': {k: v.get('status') for k, v in result['components'].items()},
                      'blockers': result['blockers'], 'targetStocks': result['targetStocks']}, ensure_ascii=True))
    raise SystemExit(2 if result['blockers'] else 0)
