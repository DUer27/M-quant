import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {RESEARCH_ONLY_STRATEGY_IDS,isStrategyPoolEntry,isStrategyPoolId} from '../strategy-pool-policy.mjs';
import {createProjectStrategyCatalog} from '../backtest/strategy-catalog.mjs';
import {createLiveComparisonService} from '../backtest/live-comparison-service.mjs';
import {buildResultsStrategyPool} from '../backtest/results-selection.mjs';

const modules=RESEARCH_ONLY_STRATEGY_IDS.map(id=>({id,name:id}));
const complete={id:'kline_assisted_confirmation',name:'完整K线辅助确认策略'};

test('模拟盘旧导入、压测上次选择及运行包不会重新启用长江策略',()=>{
  const source=readFileSync(new URL('../server.mjs',import.meta.url),'utf8');
  const functions=['readPositionStressSelection','readPositionStressImportedStrategies','buildPositionStressImportedStrategies','buildImportedStrategyState','buildPositionStressStrategyCatalog'].map(name=>{
    const start=source.indexOf('function '+name+'(');
    assert.ok(start>=0);
    return source.slice(start,source.indexOf('\n}',start)+2);
  });
  const id='structured_reversal_csi500_v1';
  const files={selected:{strategyId:id},imported:[{strategyId:id},{strategyId:complete.id}],
    pack:{capital_sleeves:[{strategy_id:id,can_start_observation:true}]},
    audit:{routes:[{strategy_id:id,decision:'ready_controlled_paper_watch'}]}};
  const context={isStrategyPoolId,positionStressSelectionPath:'selected',positionStressImportedStrategiesPath:'imported',
    paperWatchOperationsPackPath:'pack',paperWatchReadinessAuditPath:'audit',readJsonFile:file=>files[file],
    normalizePositionStressStrategy:item=>({...item,strategyId:item.strategyId||item.strategy_id}),
    csi500LcrV1LatestSelectedCodes:()=>[],positionStressExecutionParamsFor:()=>({}),positionStressAdapterFor:()=>''};
  const catalog=()=>vm.runInNewContext([...functions,'buildPositionStressStrategyCatalog()'].join('\n'),context);
  const result=catalog();
  assert.equal(result.current,null);
  assert.ok(!result.strategies.some(row=>row.strategyId===id));
  assert.deepEqual([...result.importedStrategyIds],[complete.id]);
  delete files.imported;
  assert.equal(catalog().importedStrategyIds.length,0);
});

test('仅供研究的策略从所有目录来源移除，完整K线策略及其他数据待补策略保留',()=>{
  const catalog=createProjectStrategyCatalog({projectRoot:process.cwd(),getLiveStrategies:()=>[...modules,complete,{id:'capital_follow_v0',name:'资金跟随'}],getDefinitions:()=>[...modules,complete]});
  const rows=catalog.list().strategies;
  for(const id of RESEARCH_ONLY_STRATEGY_IDS){assert.ok(!rows.some(row=>row.id===id));assert.throws(()=>catalog.preflight({strategyId:id}),error=>error.status===404);}
  assert.ok(rows.some(row=>row.id===complete.id));assert.ok(rows.some(row=>row.id==='capital_follow_v0'));
});

test('旧报告不能将已移出的研究模块重新加回策略选择池，原报告汇总不被修改',()=>{
  const history=[...modules,complete].map(row=>({...row,runs:2,engine:'core'})),before=structuredClone(history);
  const pool=buildResultsStrategyPool([...modules,complete],history);
  assert.deepEqual(pool.map(row=>row.id),[complete.id]);assert.equal(pool[0].runs,2);assert.deepEqual(history,before);
});

test('实时对比过滤陈旧策略状态，不能直接提交已经移出的模块',async t=>{
  const stale=modules.map(row=>({...row,canRunBacktest:true,defaultConfig:{},availableRange:{start:'2026-11-02',end:'2026-11-27'}}));
  const service=createLiveComparisonService({projectRoot:process.cwd(),getStrategies:()=>modules,getExecutionStatus:()=>({strategies:stale})});t.after(()=>service.close());
  const rows=service.spec().strategies;assert.ok(rows.some(row=>row.id===complete.id));
  for(const id of RESEARCH_ONLY_STRATEGY_IDS){assert.ok(!rows.some(row=>row.id===id));assert.throws(()=>service.create({strategyIds:[id],start:'2026-11-02',end:'2026-11-27',initialCash:100000}),error=>error.status===404);}
});

test('主平台定义接口过滤静态定义和历史发布来源，不影响普通策略',()=>{
  const source=readFileSync(new URL('../server.mjs',import.meta.url),'utf8'),start=source.indexOf('function getStrategyDefinitions() {'),end=source.indexOf('\n}',start)+2;
  assert.ok(start>=0&&end>start);
  const rows=vm.runInNewContext(source.slice(start,end)+'\ngetStrategyDefinitions();',{readJsonFile:()=>[...modules,complete],strategyDefinitionsPath:'unused',quantEngineerDb:{listPoolStrategies:()=>modules},isStrategyPoolEntry});
  assert.deepEqual(JSON.parse(JSON.stringify(rows)).map(row=>row.id),[complete.id]);
});
