// 重新从平台读取目录和全部池快照。年度预检仅在冻结库、成分及身份映射一致时复用。
import {createReadStream, readFileSync, writeFileSync, renameSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {strict as assert} from 'node:assert';
import {ORIGINAL_16_IDS} from './three_year_ready14.mjs';
import {createProjectStrategyCatalog} from '../platform/quant-factor-platform/backtest/strategy-catalog.mjs';
import {inspectThreeYearInputs} from '../platform/quant-factor-platform/backtest/three-year-inputs.mjs';
import {inspectLongSnapshot} from '../platform/quant-factor-platform/backtest/long-data.mjs';
import {poolStrategy} from '../platform/quant-factor-platform/backtest/pool-strategies.mjs';
import {readPoolSnapshot, poolDefaultConfig, validatePoolData} from '../platform/quant-factor-platform/backtest/pool-data.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const folder=join(root,'outputs/audits/finish16-20261214');
const read=file=>JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const frozen=join(root,'outputs/audits/recollect-20261214');
const annual=inspectLongSnapshot(root);
const hash=async file=>{
  const h=createHash('sha256');
  for await(const bytes of createReadStream(file))h.update(bytes);
  return h.digest('hex');
};
const prior=read(join(frozen,'summary.json'));
const saved=read(join(frozen,'inputs/validation.json'));
const sha=await hash(annual.file);
assert.equal(sha,annual.manifest.sha256);
assert.equal(sha,prior.annualSha256);
const catalog=createProjectStrategyCatalog({projectRoot:root});
// finish16 的财务及资金证明仅适用于当时冻结的 16 条原策略。
const inspect=()=>{
  const strategies=catalog.list().strategies.filter(s=>ORIGINAL_16_IDS.includes(s.id));
  assert.deepEqual(strategies.map(s=>s.id).sort(),[...ORIGINAL_16_IDS].sort());
  return inspectThreeYearInputs(root,strategies);
};
const report=inspect(), checks=[];
for(const entry of report.strategies){
  const item={strategyId:entry.strategyId,name:entry.name,snapshotId:entry.snapshotId,ready:false};
  try{
    if(!entry.ready)throw Object.assign(Error(entry.blocker?.message),{code:entry.blocker?.code});
    if(entry.inputKind==='shared_annual_database'){
      const tests=prior.annualChecks.filter(a=>a.strategyId===entry.strategyId);
      assert.equal(entry.snapshotId,sha);
      assert.deepEqual(tests.map(t=>t.universe).sort(),[...entry.availableUniverses].sort());
      for(const t of tests){
        assert.equal(t.finalStatus,'passed_readonly_input_audit');
        assert.equal(t.tradingDays,727);
        assert.equal(t.snapshotId,sha);
        if(t.universe==='csi300'){
          const binding=saved.annual.find(a=>a.strategyId===entry.strategyId&&a.universeId==='csi300').universeBinding;
          assert.deepEqual(entry.csi300Binding.sourceFiles,binding.sourceFiles);
          for(const row of binding.sourceFiles)assert.equal(await hash(join(root,row.file)),row.sha256);
        }
      }
      item.validation='unchanged_annual_sha256_and_prior_full_audit';
      item.universes=entry.availableUniverses;
    }else{
      const spec=poolStrategy(entry.strategyId);
      const {manifest,snapshot}=readPoolSnapshot(root,spec.id);
      assert.equal(manifest.snapshotId,entry.snapshotId);
      const result=validatePoolData(snapshot,poolDefaultConfig(spec,report.requestedRange));
      assert.equal(result.dates.length,727);
      assert.equal(Object.keys(snapshot.factorSnapshots).length,727);
      if(spec.requiredEvidence){
        const proof=read(join(folder,spec.requiredEvidence.includes('pointInTimeFinancials')
            ?'quality-installed.json':'flow-installed.json'));
        const match=proof.checks.find(c=>c.strategyId===spec.id);
        assert.equal(match.snapshotId,entry.snapshotId);
        assert.equal(match.fullCrossSections,727);
      }
      item.validation=result.audit.status;
      item.signals=result.requiredDates.length;
    }
    item.ready=true;
    item.tradingDays=727;
  }catch(e){
    item.blocker=e.code||'INPUT_AUDIT_FAILED';
    item.message=e.message.slice(0,460);
  }
  checks.push(item);
  console.log(item.strategyId,item.ready?'通过':item.blocker,item.message||'');
}
const again=inspect();
assert.deepEqual(again.strategies.map(r=>[r.strategyId,r.snapshotId]),report.strategies.map(r=>[r.strategyId,r.snapshotId]));
const summary={checkedAt:new Date().toISOString(),range:report.requestedRange,total:checks.length,
  passed:checks.filter(r=>r.ready).length,blocked:checks.filter(r=>!r.ready),strategies:checks,
  priorAnnualEvidence:{sha256:await hash(join(frozen,'summary.json')),database:sha},
  backtestExecuted:false,serverDeploymentExecuted:false};
const path=join(folder,'summary.json');
writeFileSync(path+'.tmp',JSON.stringify(summary,null,2));
renameSync(path+'.tmp',path);
console.log(JSON.stringify({passed:summary.passed,total:checks.length,blocked:summary.blocked.map(r=>r.strategyId)}));
