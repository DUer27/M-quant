"""接续已经授权的全A补采：等待现有来源任务、装配、全量因子、冻结和真实整段验收。"""
import argparse
import json
import subprocess
import sys
import time
from datetime import datetime,timezone
from pathlib import Path

from annual_completion_sources import ROOT,BASE,WORK
from annual_completion_bundle import assembly
from annual_factor_runner import INPUTS
from prepare_long_backtest import read,atomic,digest


def now():
    return datetime.now(timezone.utc).isoformat()


def stage(identity,status,detail=None):
    policy=read(BASE/'policy.json')
    for row in policy['stages']:
        if row['id']==identity:
            row['status']=status
            if detail:
                row['detail']=detail
            if status=='completed':
                row['verifiedAt']=now()
    policy['updatedAt']=now()
    atomic(BASE/'policy.json',policy)


def resume_audit():
    """关机后只复用已验收且哈希完全一致的输入，不重新装配覆盖检查点。"""
    saved = read(WORK/'paused-checkpoint.json', {})
    if saved.get('status') != 'paused' or set(saved.get('bundleInputSha256', {})) != set(INPUTS):
        raise ValueError('缺少完整的关机暂停检查点，不能跳过标准输入验收')
    bundle = ROOT/'outputs/long-backtest/bundle'
    if any(not (bundle/name).exists() or digest(bundle/name) != checksum for name, checksum in saved['bundleInputSha256'].items()):
        raise ValueError('暂停后标准输入发生变化，不能复用旧计算检查点')
    formula = saved['formula']
    if formula['componentSha256'] != digest(ROOT/'tools/annual_factor_runner.py'):
        raise ValueError('暂停后因子执行器发生变化，需要重新核验版本')
    for name, checksum in formula['dependenciesSha256'].items():
        if digest(ROOT/'tools'/name) != checksum:
            raise ValueError('暂停后因子依赖发生变化：'+name)
    source = ROOT/'outputs/core-backtest/preparation/formula/original-script.py'
    if digest(source) != saved['sourceFileSha256']:
        raise ValueError('暂停后原策略脚本发生变化，禁止沿用旧公式检查点')
    audit = read(WORK/'bundle-input-audit.json', {})
    if audit.get('status') != 'passed' or audit.get('counts', {}).get('processedStocks') != 5596:
        raise ValueError('暂停检查点没有完整全A标准输入验收')
    return audit


def execute(wait_for_sources=False, resume_existing_bundle=False, resume_from_freeze=False, resume_from_snapshot=False, fractional_share_policy='block'):
    run={'schema':'annual-completion-execution.v1','startedAt':now(),'status':'running','phase':'waiting_for_existing_adjustment_source',
         'targetStocks':5596,'requestedRange':{'start':'2023-01-01','end':'2025-12-31'},'canRunBacktest':False}
    path=WORK/'execution.json'
    atomic(path,run)
    try:
        while True:
            source=read(WORK/'adjustment-collection.json',{})
            progress=read(WORK/'adjustment-progress.json',{})
            if source.get('status')=='passed' and source.get('completed')==source.get('total')==5596:
                break
            if source.get('errors') and progress.get('processed')==progress.get('total'):
                raise ValueError('复权来源采集结束但有失败记录，必须先处理原始错误')
            if not wait_for_sources:
                raise ValueError('全量复权来源尚在采集中；本入口不会重复启动另一个采集任务')
            atomic(path,{**run,'sourceProgress':progress,'updatedAt':now()})
            print(json.dumps({'phase':run['phase'],'sourceProgress':progress}),flush=True)
            time.sleep(30)
        if read(WORK/'corporate-actions.json',{}).get('status')!='passed':
            raise ValueError('普通现金及送转权益尚未完成来源核验')
        run.update(phase='assembling_complete_standard_bundle',updatedAt=now())
        atomic(path,run)
        if resume_from_freeze or resume_from_snapshot:
            factor=read(BASE/'factor-run.json',{})
            if factor.get('status')!='passed' or factor.get('securities')!=5596 or factor.get('sessions')!=727:
                raise ValueError('冻结续跑需要已通过的完整5596只、727交易日因子结果')
            audit=read(WORK/'bundle-input-audit.json',{})
        else:
            audit=resume_audit() if resume_existing_bundle else assembly(build=True)
        if audit['status']!='passed' or audit['counts']['processedStocks']!=5596:
            raise ValueError('全A标准输入没有全部通过')
        stage('status_actions_gaps','completed','历史全A逐日状态、原始量价、复权、普通分红送转及每日限价全部装配核验；特殊重整事件保留持仓保护。')
        if not (resume_from_freeze or resume_from_snapshot):
            stage('all_a_factors','in_progress','按原公式和原权重重算5596只历史证券的完整三年逐日全A截面。')
        run.update(phase='validating_existing_snapshot' if resume_from_snapshot else 'freezing_verified_factors' if resume_from_freeze else 'full_all_a_factor_calculation_and_freeze',updatedAt=now())
        atomic(path,run)
        if not (resume_from_freeze or resume_from_snapshot):
            atomic(BASE/'factor-progress.json',{'phase':'loading_factor_inputs','status':'running','updatedAt':now()})
        if resume_from_snapshot:
            manifest=read(ROOT/'outputs/long-backtest/latest-snapshot.json',{})
            frozen=read(BASE/'snapshot-component.json',{})
            expected={'securities':5596,'bars':audit['counts']['barRows'],'memberships':audit['counts']['membershipRows'],'factors':factor['rows']}
            if (not manifest.get('snapshotId') or manifest.get('snapshotId')!=frozen.get('snapshotId')
                    or manifest.get('formula')!=factor.get('formula')
                    or manifest.get('inputSha256',{}).get('factors.jsonl')!=factor.get('factorsSha256')
                    or any(manifest.get('counts',{}).get(k)!=v for k,v in expected.items())):
                raise ValueError('既有冻结快照与完整因子或准入数据不匹配，不能跳过冻结')
            # 下一步原生引擎会逐字节校验此SQLite的SHA-256，并重新执行全部逐日准入。
        else:
            subprocess.run([sys.executable,'-B',str(ROOT/'tools/annual_components.py'),'--action','freeze' if resume_from_freeze else 'run'],cwd=ROOT,check=True)
        components=read(BASE/'components-status.json')
        if components.get('status')!='awaiting_engine_audit':
            raise ValueError('全量因子或冻结未通过：'+json.dumps(components.get('blockers'),ensure_ascii=False))
        factor=read(BASE/'factor-run.json')
        if factor.get('securities')!=5596 or factor.get('sessions')!=727 or factor.get('status')!='passed':
            raise ValueError('因子实际证券数、三年交易日或计算状态不符')
        stage('all_a_factors','completed','完整5596只历史证券、727个交易日的原策略全A因子实际重算通过。')
        stage('immutable_snapshot','completed','标准输入及因子已冻结为SHA-256标识的只读SQLite快照，等待同一快照整段账户验收。')
        stage('three_year_validation','in_progress','在冻结快照上执行2023—2025连续三年账户撮合和结果库复算验收。')
        run.update(phase='actual_three_year_backtest_and_archive',updatedAt=now())
        atomic(path,run)
        node=Path('C:/Program Files/nodejs/node.exe')
        subprocess.run([str(node),str(ROOT/'tools/run_annual_backtest.mjs'),'--fractional-share-policy',fractional_share_policy],cwd=ROOT,check=True)
        acceptance=read(WORK/'full-acceptance.json')
        if acceptance.get('status')!='passed' or acceptance.get('observations')!=727 or acceptance.get('targetStocks')!=5596:
            raise ValueError('真实全A三年整段账户验收没有通过')
        if acceptance.get('assumptions',{}).get('fractionalSharePolicy')!=fractional_share_policy:
            raise ValueError('结果采用的零碎股口径与本轮明确选择不一致')
        stage('three_year_validation','completed','完整三年实际回测、账户平衡、逐年统计及平台结果库读回复算验收通过。')
        coverage=read(BASE/'status-coverage.json')
        coverage.update(canRunBacktest=True,previousBlockers=coverage.get('blockers',[]),blockers=[],
            fullAcceptance={'source':'completion/full-acceptance.json','runId':acceptance['runId'],'snapshotId':acceptance['snapshotId']},updatedAt=now())
        atomic(BASE/'status-coverage.json',coverage)
        readiness=read(ROOT/'outputs/long-backtest/readiness.json',{})
        readiness.update(state='ready',canRunBacktest=True,blockers=[],targetStocks=5596,
            requestedRange=run['requestedRange'],fullAcceptance=coverage['fullAcceptance'],checkedAt=now())
        atomic(ROOT/'outputs/long-backtest/readiness.json',readiness)
        run.update(status='passed',phase='completed',finishedAt=now(),runId=acceptance['runId'],
            snapshotId=acceptance['snapshotId'],canRunBacktest=True)
        atomic(path,run)
        print(json.dumps(run,ensure_ascii=True),flush=True)
        return run
    except Exception as error:
        run.update(status='blocked',error=str(error),updatedAt=now(),canRunBacktest=False)
        atomic(path,run)
        print(json.dumps(run,ensure_ascii=True),flush=True)
        raise


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--wait-for-sources',action='store_true')
    resume=parser.add_mutually_exclusive_group()
    resume.add_argument('--resume-existing-bundle',action='store_true',help='验证关机检查点的输入和公式哈希后续算，不重新装配覆盖输入')
    resume.add_argument('--resume-from-freeze',action='store_true',help='完整因子已通过时重新校验并冻结，复用因子结果，随后执行实际三年回测')
    resume.add_argument('--resume-from-snapshot',action='store_true',help='复用与完整因子一致的已冻结快照，由原生引擎重新核验哈希并执行三年回测')
    parser.add_argument('--fractional-share-policy',choices=('block','floor_with_audit'),default='block',help='默认严格停止；floor_with_audit须明确选择并披露向下取整差额')
    args=parser.parse_args()
    execute(args.wait_for_sources,args.resume_existing_bundle,args.resume_from_freeze,args.resume_from_snapshot,args.fractional_share_policy)
