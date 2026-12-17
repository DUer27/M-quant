"""汇总真实补采、逐策略输入预检和免费来源限制，不运行回测。"""
from __future__ import annotations

import gzip
import json
import subprocess
from collections import Counter
from datetime import datetime, timezone

from strategy_pool_history import ROOT, DATA, read, sha256
from prepare_ohlcv_pool_backtests import atomic


def main():
    directory = ROOT / 'outputs/audits/three-year-data-fill-20261213'
    registry = read(ROOT / 'platform/quant-factor-platform/backtest/ohlcv-strategies.json')
    ids = [row['id'] for row in registry['strategies']] + ['csi500_low_crowding_reversal_index_enhancement_' + version for version in ['v0', 'v1', 'v2', 'v2_1']]
    ids.append('akshare_regime_switch_contraction_mean_reversion_v1')
    validated = []
    for identifier in ids:
        folder = ROOT / 'outputs/pool-backtest/inputs' / identifier
        manifest = read(folder / 'latest.json')
        audit = read(directory / 'input-validation' / (identifier + '.json'))
        if audit['status'] != 'passed_for_pool_snapshot' or audit['snapshotId'] != manifest['snapshotId'] or sha256(folder / (manifest['snapshotId'] + '.json')) != manifest['snapshotId']:
            raise ValueError(identifier + ' 输入指纹或预检收据不一致')
        validated.append({'strategyId': identifier, 'snapshotId': manifest['snapshotId'], 'period': manifest['period'],
                          'factorDates': audit['factorDates'], 'tradingDays': audit['tradingDays'], 'status': audit['status'], 'backtestExecuted': False})
    financial_rows, financial_sources = [], []
    for path in sorted((DATA / 'raw/financials/indicators').glob('*/batch-*/f10/*.json.gz')):
        with gzip.open(path, 'rt', encoding='utf-8') as stream:
            page = json.load(stream)
        financial_rows.extend(page['response']['result']['data'])
        financial_sources.append({'file': path.relative_to(ROOT).as_posix(), 'sha256': sha256(path)})
    batch = read(DATA / 'financial-indicators-batches.json')
    if len(financial_rows) != sum(row['rows'] for row in batch['batches']):
        raise ValueError('财务原始分页总数与批次清单不一致')
    financial = {'status': 'raw_pages_collected_not_point_in_time_ready', 'rows': len(financial_rows),
                 'securities': len({row['SECURITY_CODE'] for row in financial_rows}),
                 'updateAfterNoticeRows': sum(row['UPDATE_DATE'] > row['NOTICE_DATE'] for row in financial_rows),
                 'updateAfterTargetEndRows': sum(row['UPDATE_DATE'][:10] > '2025-12-31' for row in financial_rows),
                 'updateYears': dict(Counter(row['UPDATE_DATE'][:4] for row in financial_rows)),
                 'fieldEquivalenceVerified': False, 'originalHistoricalVersionsVerified': False, 'sourceFiles': financial_sources,
                 'note': 'UPDATE_DATE晚于公告日不证明每个数值已修改，但当前回包不能证明原公告版本；不得按NOTICE_DATE把后更新值提前使用。聚宽原指标含单季度口径，东方财富累计指标不能直接改名替代。'}
    atomic(DATA / 'financial-point-in-time-audit.json', financial)
    # 保留平台盘点中的动态策略，按现行策略池政策过滤旧清单和执行器收据。
    excluded = set(json.loads(subprocess.check_output([
        'node', '--input-type=module', '-e',
        "import {RESEARCH_ONLY_STRATEGY_IDS} from './platform/quant-factor-platform/strategy-pool-policy.mjs';"
        "console.log(JSON.stringify(RESEARCH_ONLY_STRATEGY_IDS));",
    ], cwd=ROOT, encoding='utf-8')))
    catalog = read(ROOT / 'outputs/audits/three-year-readiness-20261213/inputs.json')
    active = [row for row in catalog['strategies'] if row['strategyId'] not in excluded]
    executor_path = ROOT / 'outputs/audits/three-year-executors-20261213/validation.json'
    executor = read(executor_path) if executor_path.exists() else None
    pools = [row for row in executor['pools'] if row['strategyId'] not in excluded] if executor else []
    annual_verified = bool(executor) and len(executor['annual']) == 3 and all(row['status'] == 'passed_readonly_input_audit' for row in executor['annual'])
    pdf_manifest = read(DATA / 'cninfo-original-pdfs-manifest.json')
    pdf_progress = {key: value for key, value in pdf_manifest.items() if key != 'sources'}
    pdf_progress.update(processedSecurities=len(pdf_manifest['sources']),
                        collectedMainPdfs=sum(row.get('pdfCollected', False) for source in pdf_manifest['sources'] for row in source['reports']))
    report = {'schema': 'mquant-three-year-data-fill.v1', 'checkedAt': datetime.now(timezone.utc).isoformat(),
              'status': 'incomplete', 'requestedRange': {'start': '2023-01-01', 'end': '2025-12-31'},
              'fundingPolicy': 'free_sources_only', 'catalogTotal': len(active), 'catalogCoverageReady': sum(row['ready'] for row in active),
              'newStrategyInputsVerified': validated, 'existingAnnualInputs': {'count': 2,
                  'status': 'passed_readonly_input_audit' if annual_verified else 'coverage_only_from_catalog',
                  'auditFile': executor_path.relative_to(ROOT).as_posix() if executor else None},
              'executorIntegration': {'registeredStrategies': len({row['strategyId'] for row in executor['annual'] + pools}),
                  'annualUniversesValidated': sum(row['status'] == 'passed_readonly_input_audit' for row in executor['annual']),
                  'poolInputsValidated': sum(row['status'] == 'passed_readonly_input_audit' for row in pools),
                  'remainingDataBlockers': sum(row['status'] != 'passed_readonly_input_audit' for row in pools),
                  'file': executor_path.relative_to(ROOT).as_posix(), 'sha256': sha256(executor_path)} if executor else None,
              'memberships': read(DATA / 'membership-manifest.json'), 'benchmarks': read(DATA / 'benchmark-manifest.json'),
              'valuations': read(DATA / 'valuations/manifest.json'), 'financialRaw': {key: value for key, value in financial.items() if key != 'sourceFiles'},
              'remainingStrategies': [row for row in active if not row['ready']],
              'regimeVariant': {'strategyId': 'akshare_regime_switch_contraction_mean_reversion_v1',
                                'variant': 'regime_csi300_expanding_qcut_no_future_v1',
                                'status': 'prepared_and_input_validated',
                                'note': '原两组件权重与路由；明确用截至当日扩展分位修复全样本qcut未来泄漏。727日预检通过，不等同原事后收益。'},
              'directFreeRawData': {
                  'sinaFundflow': {key: value for key, value in read(DATA / 'sina-fundflow-manifest.json').items()
                                   if key not in ['sources', 'policy']},
                  'cninfoOriginalPdfs': pdf_progress,
                  'freeStockdb': {'status': 'not_started', 'requiresProviderQrVerification': True,
                                  'deviceIdentifierSubmitted': False, 'fullTargetCoverageVerified': False},
                  'policy': '优先免登录免扫码免费来源；原始采集不等于原策略输入就绪。'},
              'backtestExecuted': False, 'serverDeploymentExecuted': False, 'completeArchiveProduced': False}
    atomic(directory / 'completion.json', report)
    print(json.dumps({key: report[key] for key in ['status', 'catalogTotal', 'catalogCoverageReady', 'backtestExecuted', 'completeArchiveProduced']}, ensure_ascii=False))
    print(json.dumps({'newInputsVerified': len(validated), 'financialRawRows': len(financial_rows), 'financialRawSecurities': financial['securities']}, ensure_ascii=False))


if __name__ == '__main__':
    main()
