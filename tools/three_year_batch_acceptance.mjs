// 只通过 GET 读取指定批次和原始收据，不调用启动、补存、同步或恢复接口。
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {CONTRACT_VERSION,DAILY_STRATEGY_SPECS,FIRST_STRATEGY_SPEC,KLINE_STRATEGY_SPEC} from '../platform/quant-factor-platform/backtest/spec.mjs';
import {POOL_STRATEGIES} from '../platform/quant-factor-platform/backtest/pool-strategies.mjs';
import {canonicalJson} from '../platform/quant-factor-platform/backtest/contracts.mjs';
import {isStrategyPoolEntry} from '../platform/quant-factor-platform/strategy-pool-policy.mjs';
import {READY_14_IDS} from './three_year_ready14.mjs';

const api='/strategy-backtest-api/';
const common=['period','account','costs','statistics','corporateActions'];
const required=[...DAILY_STRATEGY_SPECS,...POOL_STRATEGIES].map(row=>row.id);
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const sha256=/^[a-f0-9]{64}$/;
const digest=config=>createHash('sha256').update(canonicalJson(config)).digest('hex');
export const FULL={start:'2023-01-01',end:'2025-12-31',actualStart:'2023-01-03',actualEnd:'2025-12-31',observations:727};
export const SMALL={start:'2023-01-03',end:'2023-01-06',actualStart:'2023-01-03',actualEnd:'2023-01-06',observations:4};

export function checkCatalog(catalog,ready14=false){
  const ids=catalog.strategies.map(row=>row.id);
  const wanted=ready14?READY_14_IDS:required;
  assert.ok(ids.length>=(ready14?14:16)&&wanted.every(id=>ids.includes(id)),'平台目录缺少已登记策略 '+wanted.filter(id=>!ids.includes(id)).join(','));
  assert.ok(catalog.strategies.every(isStrategyPoolEntry),'平台目录包含已移出的策略');
  assert.equal(new Set(ids).size,ids.length,'平台策略重复');
  return (ready14?[...READY_14_IDS]:ids).sort();
}

function selectedInputs(inventory,ids,ready14){
  const inputs=ready14?inventory.strategies.filter(row=>ids.includes(row.strategyId)):inventory.strategies;
  assert.deepEqual(inputs.map(row=>row.strategyId).sort(),ids,'输入清单与策略目录不一致');
  return inputs;
}

// 把服务的当前目录、可用执行器与输入清单对齐。覆盖检查不能替代运行时逐日核验。
export async function preflightBatch({request,expected,smallBatchId,repeatAfter,submit=false,ready14=false}){
  const catalog=await request(api+'strategies'),ids=checkCatalog(catalog,ready14);
  const inventory=await request(api+'three-year-inputs');
  const inputs=selectedInputs(inventory,ids,ready14);
  const missing=inputs.filter(row=>row.ready!==true||!sha256.test(row.snapshotId||''));
  assert.ok(!missing.length,'三年输入不完整 '+missing.map(row=>row.strategyId+' '+(row.blocker?.code||'快照缺失')).join(', '));
  if(!ready14)assert.ok(inventory.allReady&&inventory.total===ids.length&&inventory.ready===ids.length,'三年清单统计与目录不符');
  assert.deepEqual(inventory.requestedRange,{start:FULL.start,end:FULL.end},'服务未核对完整三年输入');
  const spec=await request(api+'spec');
  assert.ok(spec.contractVersion===CONTRACT_VERSION&&spec.canRunBacktest&&spec.resultSource==='strategy_execution_only','服务执行契约或结果来源不符');
  const service=await request(api+'execution-status');
  assert.ok(service.canRunBacktest&&Array.isArray(service.parallelRunIds),'服务未接入并行回测');
  assert.ok(!service.activeRunId&&!service.parallelRunIds.length,'已有运行中任务，请先核对任务状态 '+(service.activeRunId||service.parallelRunIds[0]));
  for(const strategy of catalog.strategies){
    const {id,defaultConfig:config}=strategy;
    if(!ids.includes(id))continue;
    const input=inputs.find(row=>row.strategyId===id);
    const route=service.strategies.find(row=>row.id===id);
    const registered=POOL_STRATEGIES.find(row=>row.id===id);
    const daily=DAILY_STRATEGY_SPECS.some(row=>row.id===id);
    assert.ok(route?.canRunBacktest&&spec.execution?.strategyIds.includes(id)&&config?.strategy?.id===id,id+' 未绑定可用执行器');
    checkParams(route.defaultConfig,config,id+' 服务默认配置');
    assert.equal(input.archiveEngine,daily?'annual':'core',id+' 归档类别不符');
    if(daily||registered)assert.equal(input.executor,daily?'long-worker.mjs':'pool-worker.mjs',id+' 执行器不符');
    assert.equal(input.universeId,config.universe.id,id+' 输入股票池不符');
    if(registered)assert.equal(config.universe.id,registered.universe,id+' 登记股票池不符');
    if(daily)assert.equal(config.universe.id,'all_a',id+' 年度默认股票池不符');
    if(id===KLINE_STRATEGY_SPEC.id)assert.equal(config.portfolio.rebalanceEveryTradingDays,5,'K线必须每5日调仓');
    assert.ok(route.availableRange?.start<=FULL.start&&route.availableRange?.end>=FULL.end,id+' 执行器不覆盖三年');
  }
  const database=await request(api+'database/runs?limit=1');
  assert.ok(Array.isArray(database.runs)&&Number.isInteger(database.total),'无法读取结果库');
  const config=structuredClone(catalog.strategies.find(row=>row.id===FIRST_STRATEGY_SPEC.id).defaultConfig);
  config.period={start:expected.start,end:expected.end,endPolicy:'explicit'};
  config.corporateActions.fractionalSharePolicy=expected.fractionalSharePolicy;
  const submission=ready14?{strategyIds:[...READY_14_IDS],config,maxConcurrency:1}:{strategyIds:catalog.strategies.map(row=>row.id),config};
  const full=expected.start===FULL.start;
  if(full&&submit)assert.ok(smallBatchId,'全期提交前须用 --small-batch-id 指定已通过的短测批次');
  let smallRows=null;
  if(smallBatchId){
    assert.match(smallBatchId,uuid,'短测 ID 无效');
    const small=await request(api+'batches/'+smallBatchId);
    const policy=small.items[0]?.config?.corporateActions?.fractionalSharePolicy;
    smallRows=await auditThreeYearBatch({request,batchId:smallBatchId,expected:{...SMALL,fractionalSharePolicy:policy},
      inventory,catalog,rejectSynthetic:true,ready14});
  }
  const {batches}=await request(api+'batches');
  const unresolved=batches.find(batch=>['queued','running','cancelling','paused'].includes(batch.status)||batch.items.some(item=>item.status==='archive_pending'));
  assert.ok(!unresolved,'存在尚未完成或待补存的批次 '+unresolved?.batchId);
  const duplicate=batches.find(batch=>batch.status==='succeeded'&&isDeepStrictEqual(batch.requestedRange,config.period)&&
    isDeepStrictEqual(batch.items.map(item=>item.strategyId).sort(),ids)&&batch.items.every(item=>{
      const defaults=catalog.strategies.find(row=>row.id===item.strategyId).defaultConfig;
      return Object.keys(defaults).every(key=>isDeepStrictEqual(item.config[key],(common.includes(key)?config:defaults)[key]));
    }));
  if(submit&&duplicate)assert.equal(repeatAfter,duplicate.batchId,'已存在同参数成功批次，请用 --batch-id='+duplicate.batchId+' 复验');
  if(repeatAfter)assert.equal(duplicate?.batchId,repeatAfter,'指定的重测批次与最近同参数成功批次不符');
  const summary={strategyIds:ids,ready:inputs.length,scope:ready14?'ready-14':'all',maxConcurrency:submission.maxConcurrency,contractVersion:spec.contractVersion,smallBatchId,
    smallVerified:smallRows?.length,duplicateBatchId:duplicate?.batchId,requiresSmallBatch:full&&!smallBatchId,
    coverageOnly:true,snapshots:Object.fromEntries(inputs.map(row=>[row.strategyId,row.snapshotId]))};
  return {catalog,inventory,submission,summary};
}

function checkParams(config,expected,description){
  for(const field of new Set([...Object.keys(expected),...Object.keys(config)])){
    assert.ok(isDeepStrictEqual(config[field],expected[field]),description+' 参数不符 '+field);
  }
}

export async function auditThreeYearBatch({request,batchId,expected,submission,catalog,inventory,rejectSynthetic=false,ready14=false}){
  assert.match(batchId,uuid,'批次 ID 无效');
  const batch=await request(api+'batches/'+batchId);
  assert.equal(batch.batchId,batchId,'返回了其他批次');
  assert.equal(batch.mode,'parallel','非并行批次');
  const failed=batch.items.filter(item=>item.status!=='succeeded'||item.error||item.errorCode||item.database?.status!=='saved');
  assert.ok(batch.status==='succeeded'&&!failed.length,
    [batch.status,batch.pauseCode,batch.message,...failed.map(item=>[item.strategyId,item.status,item.errorCode,item.error,item.database?.status].filter(Boolean).join(' '))].filter(Boolean).join(' / '));
  catalog??=await request(api+'strategies');
  inventory??=await request(api+'three-year-inputs');
  const ids=checkCatalog(catalog,ready14);
  assert.deepEqual(batch.items.map(item=>item.strategyId).sort(),ids,'批次与策略目录不一致');
  const inputs=selectedInputs(inventory,ids,ready14);
  assert.equal(new Set(batch.items.map(item=>item.runId)).size,ids.length,'runId 重复');
  const {start,end,actualStart,actualEnd,observations,fractionalSharePolicy}=expected;
  if(start===FULL.start&&end===FULL.end)assert.deepEqual({start,end,actualStart,actualEnd,observations},FULL,'全区间必须覆盖 727 个交易日');
  assert.ok(['block','floor_with_audit'].includes(fractionalSharePolicy),'零碎股口径无效');
  const period={start,end,endPolicy:'explicit'};
  assert.deepEqual(batch.requestedRange,period,'批次请求区间错误');
  if(submission){
    assert.deepEqual([...submission.strategyIds].sort(),ids,'页面提交的策略不完整');
    assert.deepEqual(submission.config.period,period,'页面提交区间错误');
  }
  // 复验历史批次时，无原始页面请求，取首项的共同设置，与全批次和预期口径交叉核对。
  const shared=submission?submission.config:batch.items[0].config;
  assert.deepEqual(shared.period,period,'共同参数区间错误');
  assert.equal(shared.corporateActions.fractionalSharePolicy,fractionalSharePolicy,'零碎股口径与预期不符');
  const rows=[],errors=[];
  for(const item of batch.items){
    const {strategyId,runId}=item;
    try{
      assert.match(runId,uuid,'运行 ID 无效');
      const defaults=catalog.strategies.find(row=>row.id===strategyId).defaultConfig;
      assert.ok(defaults?.strategy.id===strategyId,'缺少该策略的独立默认参数');
      const config=structuredClone(defaults);
      for(const key of common)config[key]=shared[key];
      if(strategyId===KLINE_STRATEGY_SPEC.id)assert.equal(config.portfolio.rebalanceEveryTradingDays,5,'K线必须每5日调仓');
      checkParams(item.config,config,'批次');
      const engine=DAILY_STRATEGY_SPECS.some(row=>row.id===strategyId)?'annual':'core';
      const input=inputs.find(row=>row.strategyId===strategyId);
      if(ready14||start===FULL.start&&end===FULL.end)assert.equal(input.ready,true,'未通过三年输入覆盖检查');
      assert.equal(input.archiveEngine,engine,'输入归档类别错误');
      assert.equal(input.universeId,config.universe.id,'输入股票池不符');
      assert.match(input.snapshotId,sha256,'快照指纹无效');
      assert.equal(item.engine,engine,'队列归档类别错误');
      const id=engine+':'+runId;
      assert.equal(item.database.id,id,'归档收据不匹配');
      const job=await request(api+'runs/'+runId);
      assert.ok(job.status==='succeeded'&&!job.error&&!job.errorCode,'任务未成功');
      assert.ok(job.database?.status==='saved'&&job.database.id===id,'任务归档待补或未确认');
      const row=await request(api+'database/runs/'+encodeURIComponent(id));
      const configHash=digest(config);
      for(const [label,record] of [['任务',job],['归档',row]]){
        assert.equal(record.runId,runId,label+'运行 ID 不符');
        assert.equal(record.strategyId,strategyId,label+'策略不符');
        assert.equal(record.engine,engine,label+'类别不符');
        assert.equal(record.snapshotId,input.snapshotId,label+'快照不符');
        checkParams(record.config,config,label);
        assert.equal(record.configHash,configHash,label+'参数指纹不符');
      }
      assert.equal(row.id,id,'归档 ID 不符');
      assert.equal(row.universeId,config.universe.id,'归档股票池不符');
      assert.equal(row.benchmarkId,config.benchmark.id,'归档基准不符');
      assert.equal(row.initialCash,config.account.initialCash,'归档初始资金不符');
      assert.deepEqual([row.requestedStart,row.requestedEnd],[start,end],'归档请求区间错误');
      assert.deepEqual([row.start,row.end,row.observations],[actualStart,actualEnd,observations],'实际区间或交易日数不符');
      assert.equal(row.provenance?.source,'strategy_execution','缺少执行来源');
      if(rejectSynthetic)assert.ok(!/synthetic[-_ ](?:test|fixture)|合成测试|隔离验收合成输入/i.test(
        JSON.stringify([row.provenance.sourceName,row.provenance.calendarYears,row.provenance.availabilityModel])),'合成输入不能用于真实验收');
      assert.equal(row.provenance.snapshotId,input.snapshotId,'归档来源快照不符');
      for(const name of ['cashLedger','portfolioValuation','realizedAndOpenPnl','nonnegativeCash','allSignalsBeforeFills'])assert.equal(row.checks?.[name],true,'账户核验失败 '+name);
      assert.ok(!Object.values(row.checks).includes(false),'归档存在失败核验');
      const allocation=row.fractionalAllocation;
      assert.equal(allocation?.policy,fractionalSharePolicy,'归档零碎股口径不符');
      assert.ok(Number.isInteger(allocation.count)&&allocation.count>=0&&
        [allocation.discardedFractionalQuantity,allocation.estimatedValueDifference].every(n=>Number.isFinite(n)&&n>=0),'缺少零碎股披露');
      if(fractionalSharePolicy==='block'||allocation.count===0){
        assert.deepEqual([allocation.count,allocation.discardedFractionalQuantity,allocation.estimatedValueDifference],[0,0,0],'零碎股披露与口径不符');
      }
      rows.push({strategyId,runId,engine,id,snapshotId:row.snapshotId,configHash,universeId:row.universeId,observations,
        start:row.start,end:row.end,rebalanceEveryTradingDays:config.portfolio.rebalanceEveryTradingDays,
        fractionalSharePolicy,fractionalAllocation:allocation});
    }catch(error){errors.push(strategyId+' '+error.message);}
  }
  if(errors.length)throw Object.assign(Error(errors.join('\n')),{errors,verified:rows});
  return rows;
}
