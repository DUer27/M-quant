// 汇总两路复采与当前策略目录的逐日输入预检，不创建账户或回测任务。
import {readFileSync,writeFileSync,renameSync,existsSync,createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createProjectStrategyCatalog} from '../platform/quant-factor-platform/backtest/strategy-catalog.mjs';
import {inspectThreeYearInputs} from '../platform/quant-factor-platform/backtest/three-year-inputs.mjs';
import {inspectLongSnapshot} from '../platform/quant-factor-platform/backtest/long-data.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const folder=join(root,'outputs/audits/recollect-20261214');
const read=name=>JSON.parse(readFileSync(join(folder,name),'utf8').replace(/^\uFEFF/,''));
async function digest(file){
  const hash=createHash('sha256');
  for await(const chunk of createReadStream(file))hash.update(chunk);
  return hash.digest('hex');
}
const annual=inspectLongSnapshot(root);
if(!annual.available)throw Error('年度行情文件不可读');
const prior=read('inputs/validation.json');
const annualResults=prior.annual.map(row=>{
  const file='retry/'+row.strategyId+'-'+row.universeId+'.json';
  const audit=existsSync(join(folder,file))?read(file):row;
  return {strategyId:audit.strategyId,universe:audit.universeId,initialStatus:row.status,initialCode:row.code,
    finalStatus:audit.status,verification:audit.audit?.validation,tradingDays:audit.audit?.tradingDays,snapshotId:audit.snapshotId,
    warmup:audit.warmup?.symbols,failure:audit.message};
});
const finance=read('financial/result.json'),flow=read('flow/summary.json'),verification=read('flow/verified.json'),
      cninfo=read('cninfo/summary.json'),pdf=read('pdf-check/manifest.json');
if(!verification.checksPassed || flow.succeeded!==369 || cninfo.securities!==369 || cninfo.failures.length ||
   pdf.processed!==pdf.targetFiles || pdf.failed || finance.sha256!==await digest(join(root,finance.file)) ||
   finance.recollectionSha256!==await digest(join(folder,'structured/verified.json')))throw Error('复采证据不完整');
const fullSha=await digest(annual.file);
if(fullSha!==annual.manifest.sha256)throw Error('年度数据库内容变动，需重检');
const catalog=createProjectStrategyCatalog({projectRoot:root});
const report=inspectThreeYearInputs(root,catalog.list().strategies);
const checks=report.strategies.map(r=>{
  const daily=annualResults.filter(a=>a.strategyId===r.strategyId);
  const pool=prior.pools.find(a=>a.strategyId===r.strategyId);
  if(!daily.length&&!pool)throw Error('目录与预检列表不一致 '+r.strategyId);
  const ok=r.ready&&(daily.length?daily.every(a=>a.finalStatus==='passed_readonly_input_audit'&&a.tradingDays===727&&a.snapshotId===fullSha):
    pool.status==='passed_readonly_input_audit'&&pool.tradingDays===727&&pool.snapshotId===r.snapshotId);
  return {id:r.strategyId,name:r.name,ready:!!ok,blocker:ok?undefined:r.blocker?.code||pool?.code||'READONLY_AUDIT_FAILED',
          snapshotId:r.snapshotId,days:ok?727:undefined};
});
const summary={checkedAt:new Date().toISOString(),range:report.requestedRange,strategies:checks,total:checks.length,
  passed:checks.filter(r=>r.ready).length,blocked:checks.filter(r=>!r.ready),annualChecks:annualResults,annualSha256:fullSha,
  finance,originalIndex:{securities:cninfo.securities,pages:cninfo.pages,unchangedPages:cninfo.unchangedPages,
  repeatedPDFs:pdf.processed,identical:pdf.same},fundflow:{succeeded:flow.succeeded,failed:flow.failed,required:flow.requiredRows,
  valid:flow.currentValid,missing:flow.missing,recovered:flow.recovered,changed:flow.changed,date:flow.gapDate,
  classificationVerified:verification.joinquantEquivalenceVerified,availabilityVerified:verification.decisionTimeVisibilityVerified},
  backtestExecuted:false,serverDeploymentExecuted:false};
const file=join(folder,'summary.json');
writeFileSync(file+'.tmp',JSON.stringify(summary,null,2));
renameSync(file+'.tmp',file);
console.log(JSON.stringify({total:summary.total,passed:summary.passed,blocked:summary.blocked.map(s=>s.id),annualSha256:fullSha}));
