import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {readAnnualPipeline} from '../backtest/pipeline-status.mjs';
import {createLongBacktestService} from '../backtest/long-service.mjs';
function fixture(t){
  const project=mkdtempSync(join(tmpdir(),'mquant-pipeline-')),root=join(project,'outputs/long-backtest'),base=join(root,'pipeline');mkdirSync(base,{recursive:true});
  t.after(()=>rmSync(project,{recursive:true,force:true}));
  const put=(file,value)=>writeFileSync(join(base,file),JSON.stringify(value));
  return {project,root,base,put};
}
test('无补采记录时兼容原年度服务，不伪造就绪',t=>{
  const f=fixture(t);assert.equal(readAnnualPipeline(f.root),null);const spec=createLongBacktestService({projectRoot:f.project}).spec();assert.equal(spec.canSubmit,false);assert.equal(spec.pipeline,null);
});
test('显示修正后的独立证券数量，保留用户指定五阶段顺序',t=>{
  const f=fixture(t),ids=['security_master','status_actions_gaps','all_a_factors','immutable_snapshot','three_year_validation'];
  f.put('policy.json',{requestedRange:{start:'2023-01-01',end:'2025-12-31'},masterSummary:{targetStocks:5596},stages:ids.map((id,i)=>({id,status:i<2?'in_progress':'pending'}))});
  f.put('status-coverage.json',{targetStocks:5597,state:'partial',counts:{missingStRows:100},stocks:[{code:'hidden-large-detail'}],canRunBacktest:false});
  const value=readAnnualPipeline(f.root);assert.equal(value.targetStocks,5596);assert.deepEqual(value.stages.map(x=>x.id),ids);assert.equal(value.coverage.counts.missingStRows,100);assert.equal(value.canRunBacktest,false);assert.ok(!JSON.stringify(value).includes('hidden-large-detail'));
});
test('替代源连接成功不能使未完成数据准入的回测变为可运行',t=>{
  const f=fixture(t);f.put('policy.json',{masterSummary:{targetStocks:5596},stages:[{id:'security_master',status:'in_progress'}]});
  f.put('collection-status.json',{state:'partial_alternative_sources_connected',sourceStates:{baostock:{state:'disabled_access_denied'},szse:{state:'connected'},sse:{state:'connected'}}});
  f.put('szse-name-intervals.json',{sourceRecords:7513,stocksWithIntervals:2949,crossCheck:{matchingRows:1011629,conflictingRows:0},intervals:{huge:'not returned'}});
  f.put('status-coverage.json',{state:'partial',counts:{resolvedStatusRows:100},canRunBacktest:false});
  const service=createLongBacktestService({projectRoot:f.project}),spec=service.spec();assert.equal(spec.pipeline.alternateSources.szse.records,7513);assert.equal(spec.pipeline.collection.sourceStates.baostock.state,'disabled_access_denied');assert.equal(spec.canSubmit,false);assert.throws(()=>service.create({}),/年度数据未就绪/);
});
test('代码沿革已验收时展示批次日期，其他数据缺口仍阻断回测',t=>{
  const f=fixture(t);f.put('policy.json',{masterSummary:{targetStocks:5596,unresolvedSymbolEffectiveDates:0},stages:[{id:'security_master',status:'completed'},{id:'status_actions_gaps',status:'in_progress'}]});
  f.put('symbol-history-verification.json',{status:'passed',targetStocks:5596,structure:{bseAliases:248,pilotAliases:6,batchAliases:242,allAliases:249,missingEffectiveDates:0},pilotDate:'2025-05-06',batchDate:'2025-10-09',prices:{counts:{uniqueObservedSecurityDays:208204},details:['large-detail-not-returned']}});
  f.put('status-coverage.json',{state:'partial',counts:{missingStRows:1669391},canRunBacktest:false});
  const spec=createLongBacktestService({projectRoot:f.project}).spec();assert.equal(spec.pipeline.masterSummary.unresolvedSymbolEffectiveDates,0);assert.equal(spec.pipeline.symbolHistory.structure.allAliases,249);assert.equal(spec.pipeline.symbolHistory.pilotDate,'2025-05-06');assert.equal(spec.pipeline.stages[0].status,'completed');assert.equal(spec.canSubmit,false);assert.ok(!JSON.stringify(spec.pipeline).includes('large-detail-not-returned'));
});

test('三组件通过情况与整体可运行状态分开，已完成ST和基准不展示陈旧缺口',t=>{
  const f=fixture(t);f.put('policy.json',{masterSummary:{targetStocks:5596},stages:[{id:'all_a_factors',status:'pending'}]});
  f.put('status-coverage.json',{counts:{missingStRows:0},blockers:['历史ST状态仍有327个证券日待核验','完整三年的沪深300基准尚未通过年度准入核验','停复牌交易状态仍有未知日期'],canRunBacktest:false});
  f.put('st-acceptance.json',{status:'passed'});
  f.put('components-status.json',{status:'blocked',components:{benchmark:{status:'passed',expectedRows:728},formulaValidation:{status:'passed',comparedValues:6300},factors:{status:'blocked',error:'缺少标准输入'},snapshot:{status:'blocked'}}});
  const value=readAnnualPipeline(f.root);
  assert.equal(value.components.results.benchmark.expectedRows,728);
  assert.equal(value.components.results.formulaValidation.comparedValues,6300);
  assert.equal(value.components.results.factors.status,'blocked');
  assert.deepEqual(value.coverage.blockers,['停复牌交易状态仍有未知日期']);
  assert.equal(value.canRunBacktest,false);
  assert.equal(createLongBacktestService({projectRoot:f.project}).spec().canSubmit,false);
});
