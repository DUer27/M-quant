import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,copyFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {createPaperBacktest,comparePaperDay} from '../paper-backtest.mjs';
import {readCoreSnapshot} from '../backtest/core-data.mjs';
import {runCoreBacktest} from '../backtest/core-engine.mjs';

const project=resolve(import.meta.dirname,'../../..');
const actual=readCoreSnapshot(project),referenceId=randomUUID(),frames=[];
const reference=await runCoreBacktest(actual.snapshot,{}, {runId:referenceId,snapshotId:actual.manifest.snapshotId},()=>{},frame=>frames.push(frame));
Object.assign(frames.at(-1),{orders:reference.orders,events:reference.events});
const root=mkdtempSync(join(tmpdir(),'mquant-paper-link-'));
const dataFolder=join(root,'outputs/core-backtest/snapshots',actual.manifest.snapshotId),runFolder=join(root,'outputs/core-backtest/runs',referenceId);
mkdirSync(dataFolder,{recursive:true});mkdirSync(runFolder,{recursive:true});
copyFileSync(join(project,'outputs/core-backtest/snapshots',actual.manifest.snapshotId,'data.json'),join(dataFolder,'data.json'));
writeFileSync(join(root,'outputs/core-backtest/latest-snapshot.json'),JSON.stringify(actual.manifest));
const job={runId:referenceId,status:'succeeded',strategyId:reference.strategy.id,config:reference.config,configHash:reference.configHash,snapshotId:actual.manifest.snapshotId,createdAt:'2026-12-07T12:00:00.000Z'};
writeFileSync(join(runFolder,'job.json'),JSON.stringify(job));writeFileSync(join(runFolder,'result.json'),JSON.stringify(reference));
const make=options=>{const storageRoot=mkdtempSync(join(tmpdir(),'mquant-paper-accounts-'));return {storageRoot,service:createPaperBacktest({projectRoot:root,storageRoot,...options})};};
async function complete(service,id){const until=Date.now()+30000;let value;do{await new Promise(r=>setTimeout(r,30));value=service.view(id);}while(value.status==='preparing'&&Date.now()<until);assert.equal(value.status,'ready',value.error);return value;}

test('每日状态在发生当日冻结，之后成交和撤单不提前出现',()=>{
  assert.equal(frames.length,20);assert.equal(frames[0].fills.length,0);assert.ok(frames[0].orders.length>0);
  assert.ok(frames[0].orders.every(row=>row.status==='submitted'&&row.filledQuantity===0));
  assert.ok(frames[1].fills.length>0);assert.ok(frames[0].events.every(row=>row.date<=frames[0].date));
  for(const frame of frames){assert.ok(frame.signals.every(row=>row.date<=frame.date));assert.ok(frame.fills.every(row=>row.date<=frame.date));assert.ok(frame.orders.every(row=>row.signalDate<=frame.date));assert.ok(comparePaperDay(frame,reference).matched);}
});
test('检测读取实际文件，不把缺失年度数据库与清单计数视为可用',()=>{
  const {service}=make(),data=service.readiness();assert.equal(data.core.available,true);assert.equal(data.core.stocks,300);assert.equal(data.annual.available,false);assert.equal(data.annual.code,'LONG_SNAPSHOT_REQUIRED');assert.equal(data.references[0].available,true);
});
test('年度清单存在而数据库缺失时仍明确阻断',()=>{
  const dir=join(root,'outputs/long-backtest');mkdirSync(dir,{recursive:true});const snapshotId='a'.repeat(64);
  writeFileSync(join(dir,'latest-snapshot.json'),JSON.stringify({snapshotId,sha256:snapshotId,file:'data.sqlite',counts:{bars:5081502}}));
  const data=make().service.readiness();assert.equal(data.annual.available,false);assert.equal(data.annual.filePresent,false);assert.equal(data.annual.code,'LONG_SNAPSHOT_FILE_MISSING');
});
test('K线辅助使用同版公式可独立重算，旧公式归档须先重新回测',async()=>{
  const id=randomUUID(),report=await runCoreBacktest(actual.snapshot,{strategy:{id:'kline_assisted_confirmation'}},{runId:id,snapshotId:actual.manifest.snapshotId});
  const directory=join(root,'outputs/core-backtest/runs',id);mkdirSync(directory,{recursive:true});
  writeFileSync(join(directory,'job.json'),JSON.stringify({...job,runId:id,strategyId:report.strategy.id,config:report.config,configHash:report.configHash}));
  writeFileSync(join(directory,'result.json'),JSON.stringify(report));
  const {service}=make(),account=service.begin({referenceRunId:id,requestId:randomUUID()});let value=await complete(service,account.id);
  for(let i=1;i<20;i++)value=service.advance({id:value.id,expectedRevision:value.revision});
  assert.equal(value.comparison.mismatchedDays,0);assert.equal(value.frame.account.equity,report.finalAccount.equity);
  report.provenance.formulaSha256='0'.repeat(64);writeFileSync(join(directory,'result.json'),JSON.stringify(report));
  assert.equal(service.readiness().references.find(row=>row.runId===id).available,false);
  assert.throws(()=>service.begin({referenceRunId:id,requestId:randomUUID()}),/公式版本/);
});
test('独立工作线程重算20日，逐日现金持仓费用成交信号与原回测一致，导出不泄露未来',async()=>{
  const {service,storageRoot}=make(),requestId=randomUUID(),started=service.begin({referenceRunId:referenceId,requestId});
  assert.equal(service.begin({referenceRunId:referenceId,requestId}).id,started.id);
  assert.throws(()=>service.begin({referenceRunId:referenceId,requestId:randomUUID()}),/正在准备/);
  let value=await complete(service,started.id);assert.equal(value.currentDate,'2026-11-02');assert.equal(value.daily.length,1);assert.equal(value.frame.fills.length,0);
  const firstExport=service.exportAccount(value.id);assert.equal(firstExport.finalAccount,undefined);assert.equal(firstExport.metrics,undefined);assert.equal(firstExport.comparison.checkedDays,1);
  for(let i=1;i<20;i++){const previous=value;value=service.advance({id:value.id,expectedRevision:value.revision});assert.equal(value.currentDate,frames[i].date);assert.equal(value.daily.length,i+1);assert.equal(value.comparison.mismatchedDays,0);assert.equal(value.frame.account.cash,reference.daily[i].cash);assert.throws(()=>service.advance({id:previous.id,expectedRevision:previous.revision}),/版本/);}
  assert.equal(value.status,'completed');assert.equal(value.comparison.checkedDays,20);assert.equal(value.frame.account.equity,reference.finalAccount.equity);
  assert.throws(()=>service.advance({id:value.id,expectedRevision:value.revision}),/最后交易日/);
  assert.equal(service.list().length,1);assert.ok(value.binding.rulesHash);assert.ok(value.binding.codeHashes['backtest/account-engine.mjs']);
  const restored=createPaperBacktest({projectRoot:root,storageRoot});assert.deepEqual(restored.view(value.id),value);
  const metaFile=join(storageRoot,value.id,'account.json'),savedMeta=readFileSync(metaFile),changedMeta=JSON.parse(savedMeta);changedMeta.config.account.initialCash+=100;writeFileSync(metaFile,JSON.stringify(changedMeta));assert.throws(()=>restored.view(value.id),/配置身份/);writeFileSync(metaFile,savedMeta);
  writeFileSync(join(storageRoot,value.id,'trace.json'),'{}');assert.throws(()=>restored.view(value.id),/SHA-256/);
});
test('拒绝路径遍历、参数覆盖、缺失请求ID及不存在的回测',()=>{
  const {service}=make();for(const id of ['../x','C:/x','',null])assert.throws(()=>service.view(id),/ID/);
  assert.throws(()=>service.begin({referenceRunId:referenceId}),/请求ID/);
  assert.throws(()=>service.begin({referenceRunId:referenceId,requestId:randomUUID(),config:{}}),/仅接受/);
  assert.throws(()=>service.begin({referenceRunId:randomUUID(),requestId:randomUUID()}),/归档缺失/);
});
test('不支持的策略及配置身份不一致明确阻断',()=>{
  const {service}=make();try{
    writeFileSync(join(runFolder,'job.json'),JSON.stringify({...job,strategyId:'unknown'}));assert.throws(()=>service.begin({referenceRunId:referenceId,requestId:randomUUID()}),/尚未接通/);
    writeFileSync(join(runFolder,'job.json'),JSON.stringify({...job,configHash:'0'.repeat(64)}));assert.throws(()=>service.begin({referenceRunId:referenceId,requestId:randomUUID()}),/身份不一致/);
  }finally{writeFileSync(join(runFolder,'job.json'),JSON.stringify(job));}
});
test('快照被替换会阻断，不切换到其他数据源',()=>{
  const {service}=make(),file=join(root,'outputs/core-backtest/latest-snapshot.json');try{writeFileSync(file,JSON.stringify({...actual.manifest,sha256:'0'.repeat(64)}));assert.equal(service.readiness().core.available,false);assert.throws(()=>service.begin({referenceRunId:referenceId,requestId:randomUUID()}),/清单无效/);}finally{writeFileSync(file,JSON.stringify(actual.manifest));}
});
test('失败或服务重启不发布部分账户，也不写旧账户命名空间',()=>{
  const worker=new EventEmitter(),{service,storageRoot}=make({workerFactory:()=>worker});
  const value=service.begin({referenceRunId:referenceId,requestId:randomUUID()});
  assert.equal(createPaperBacktest({projectRoot:root,storageRoot}).view(value.id).status,'interrupted');
  worker.emit('message',{type:'failure',message:'测试失败'});assert.equal(service.view(value.id).status,'failed');assert.equal(service.view(value.id).frame,undefined);
  assert.equal(readdirSync(join(root,'outputs')).includes('live-market-data'),false);
});
test('对照能发现费用和持仓差异，不因同策略同快照直接显示通过',()=>{
  const changed=structuredClone(frames[1]);changed.account.holdings[0].quantity+=100;changed.fills[0].commission+=1;
  const result=comparePaperDay(changed,reference);assert.equal(result.matched,false);assert.equal(result.checks.holdings,false);assert.equal(result.checks.fees,false);assert.equal(result.checks.fills,false);
});
test('个股图只读账户冻结输入和当前日期，预热保留但未来行情不进入响应',async()=>{
  const {service,storageRoot}=make(),account=service.begin({referenceRunId:referenceId,requestId:randomUUID()});let view=await complete(service,account.id);
  const file=join(storageRoot,account.id,'account.json'),before=readFileSync(file),chart=service.chart(account.id);
  assert.equal(chart.accountId,account.id);assert.equal(chart.snapshotId,actual.manifest.snapshotId);assert.equal(chart.revision,view.revision);assert.equal(chart.symbols.length,300);assert.ok(chart.bars.length<=240);assert.ok(chart.bars.every(b=>b.date<=view.currentDate));assert.equal(chart.bars.at(-1).date,view.currentDate);assert.ok(!JSON.stringify(chart).includes('2026-11-27'));assert.equal(chart.adjust,'none');assert.deepEqual(readFileSync(file),before);
  assert.throws(()=>service.chart(account.id,'../x'),/代码/);assert.throws(()=>service.chart(account.id,'999999'),/范围/);
  view=service.advance({id:account.id,expectedRevision:view.revision});const fill=view.frame.fills[0],later=service.chart(account.id,fill.code);assert.equal(later.currentDate,view.currentDate);assert.equal(later.revision,view.revision);assert.ok(later.bars.every(b=>b.date<=view.currentDate));assert.equal(later.bars.at(-1).open,Number(actual.snapshot.stocks[fill.code].bars.find(b=>b.date===view.currentDate).open));
});
