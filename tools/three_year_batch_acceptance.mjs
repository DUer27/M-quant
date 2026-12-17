// 只通过 GET 读取指定批次和原始收据，不调用启动、补存、同步或恢复接口。
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {CONTRACT_VERSION,DAILY_STRATEGY_SPECS,FIRST_STRATEGY_SPEC,KLINE_STRATEGY_SPEC} from '../platform/quant-factor-platform/backtest/spec.mjs';
import {POOL_STRATEGIES,POOL_VARIANT} from '../platform/quant-factor-platform/backtest/pool-strategies.mjs';
import {canonicalJson} from '../platform/quant-factor-platform/backtest/contracts.mjs';
import {isStrategyPoolEntry} from '../platform/quant-factor-platform/strategy-pool-policy.mjs';
import {READY_14_IDS,ORIGINAL_16_IDS,LOW_MEMORY_MIN_HEAP_BYTES} from './three_year_ready14.mjs';

const api='/strategy-backtest-api/';
const common=['period','account','costs','statistics','corporateActions'];
const required=[...DAILY_STRATEGY_SPECS,...POOL_STRATEGIES].map(row=>row.id);
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const sha256=/^[a-f0-9]{64}$/;
const digest=config=>createHash('sha256').update(canonicalJson(config)).digest('hex');
export const FULL={start:'2023-01-01',end:'2025-12-31',actualStart:'2023-01-03',actualEnd:'2025-12-31',observations:727};
export const SMALL={start:'2023-01-03',end:'2023-01-06',actualStart:'2023-01-03',actualEnd:'2023-01-06',observations:4};

export function batchScope({ready14=false,original16=false,lowMemory=false}={}){
  assert.ok(!(ready14&&original16),'--ready-14 与 --original-16 不能同时使用');
  const fixed=original16?ORIGINAL_16_IDS:ready14?READY_14_IDS:null;
  assert.ok(!lowMemory||fixed,'--low-memory 仅支持 --ready-14 或 --original-16');
  return {fixed,name:original16?'original-16':ready14?'ready-14':'all'};
}

export function checkCatalog(catalog,ready14=false,original16=false){
  const ids=catalog.strategies.map(row=>row.id);
  const {fixed}=batchScope({ready14,original16});
  const wanted=fixed||required;
  assert.ok(wanted.every(id=>ids.includes(id)),'平台目录缺少已登记策略 '+wanted.filter(id=>!ids.includes(id)).join(','));
  assert.ok(catalog.strategies.every(isStrategyPoolEntry),'平台目录包含已移出的策略');
  assert.equal(new Set(ids).size,ids.length,'平台策略重复');
  return (fixed?[...fixed]:ids).sort();
}

function selectedInputs(inventory,ids,fixed){
  const inputs=fixed?inventory.strategies.filter(row=>ids.includes(row.strategyId)):inventory.strategies;
  assert.deepEqual(inputs.map(row=>row.strategyId).sort(),ids,'输入清单与策略目录不一致');
  if(fixed===ORIGINAL_16_IDS&&inputs.every(row=>row.ready)){
    const annual=inputs.filter(r=>DAILY_STRATEGY_SPECS.some(d=>d.id===r.strategyId));
    assert.equal(annual.length,2,'原16条应有两条年度策略');
    assert.equal(annual[0].snapshotId,annual[1].snapshotId,'年度底库不一致');
    assert.equal(new Set(inputs.map(r=>r.snapshotId)).size,15,'原16条需共享年度库和14份独立策略快照');
  }
  return inputs;
}

function checkRange({start,end,actualStart,actualEnd,observations}){
  assert.deepEqual({start,end,actualStart,actualEnd,observations},start===FULL.start?FULL:SMALL,'原16条仅接受固定4日短测或727日全期');
}

function checkOriginalInput(config,input){
  const id=input.strategyId,annual=DAILY_STRATEGY_SPECS.find(r=>r.id===id);
  const spec=annual||POOL_STRATEGIES.find(r=>r.id===id);
  assert.ok(spec,id+' 未找到原策略规则');
  assert.deepEqual(config.strategy,{id,version:spec.version||'v1',variant:spec.variant||POOL_VARIANT},id+' 原策略版本不符');
  assert.equal(config.universe.id,annual?'all_a':spec.universe,id+' 原策略股票池不符');
  assert.equal(input.executor,annual?'long-worker.mjs':'pool-worker.mjs',id+' 执行器不符');
  if(!annual)assert.ok(input.availableRange?.start<=FULL.start&&input.availableRange?.end>=FULL.end,id+' 专属输入不覆盖三年');
}

function checkSinaResearchInput(config,input){
  const spec=POOL_STRATEGIES.find(s=>s.id===input.strategyId);
  if(!spec?.sinaResearch)return;
  assert.equal(config.strategy.variant,spec.variant,spec.id+' 新浪研究版策略版本不符');
  assert.equal(config.portfolio.rebalanceEveryTradingDays,5,spec.id+' 新浪研究版须每5日观察');
  assert.ok(input.researchOnly===true&&input.parentId===spec.parentId&&input.variant===spec.variant&&
    input.lagTradingDays===1&&input.publicationTimeVerified===false,spec.id+' 新浪研究版输入身份或可见时点假设不符');
  assert.deepEqual(input.requiredInputEvidence,spec.requiredEvidence,spec.id+' 新浪研究版输入证据类型不符');
}

// 短测与全期允许区间和零碎股口径不同。其他参数、实际执行版本和输入应完全相同。
function pairConfigHash(config){
  const copy=structuredClone(config);
  delete copy.period;
  delete copy.corporateActions.fractionalSharePolicy;
  return digest(copy);
}

// 把服务的当前目录、可用执行器与输入清单对齐。覆盖检查不能替代运行时逐日核验。
export async function preflightBatch({request,expected,smallBatchId,repeatAfter,submit=false,ready14=false,original16=false,lowMemory=false}){
  const {fixed,name}=batchScope({ready14,original16,lowMemory});
  if(original16)checkRange(expected);
  const service=await request(api+'execution-status');
  if(lowMemory){
    assert.equal(service.lowMemory,true,'服务没有启用低内存保护，要求 lowMemory=true');
    assert.equal(service.batchConcurrency,1,'低内存模式要求服务端 batchConcurrency=1');
    assert.ok(Number.isSafeInteger(service.heapLimitBytes)&&service.heapLimitBytes>=LOW_MEMORY_MIN_HEAP_BYTES,
      '无法确认服务端 V8 堆上限达到 '+LOW_MEMORY_MIN_HEAP_BYTES/2**20+' MiB');
  }
  const catalog=await request(api+'strategies'),ids=checkCatalog(catalog,ready14,original16);
  const inventory=await request(api+'three-year-inputs');
  const inputs=selectedInputs(inventory,ids,fixed);
  const missing=inputs.filter(row=>row.ready!==true||!sha256.test(row.snapshotId||''));
  assert.ok(!missing.length,'三年输入不完整 '+missing.map(row=>row.strategyId+' '+(row.blocker?.code||'快照缺失')).join(', '));
  if(!fixed)assert.ok(inventory.allReady&&inventory.total===ids.length&&inventory.ready===ids.length,'三年清单统计与目录不符');
  assert.deepEqual(inventory.requestedRange,{start:FULL.start,end:FULL.end},'服务未核对完整三年输入');
  const spec=await request(api+'spec');
  assert.ok(spec.contractVersion===CONTRACT_VERSION&&spec.canRunBacktest&&spec.resultSource==='strategy_execution_only','服务执行契约或结果来源不符');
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
    if(original16)checkOriginalInput(config,input);
    if(registered?.sinaResearch)checkSinaResearchInput(config,input);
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
  const submission=fixed?{strategyIds:[...fixed],config,maxConcurrency:1}:{strategyIds:catalog.strategies.map(row=>row.id),config};
  const full=expected.start===FULL.start;
  if(full&&submit)assert.ok(smallBatchId,'全期提交前须用 --small-batch-id 指定已通过的短测批次');
  let smallRows=null;
  if(smallBatchId){
    assert.match(smallBatchId,uuid,'短测 ID 无效');
    const small=await request(api+'batches/'+smallBatchId);
    const policy=small.items[0]?.config?.corporateActions?.fractionalSharePolicy;
    smallRows=await auditThreeYearBatch({request,batchId:smallBatchId,expected:{...SMALL,fractionalSharePolicy:policy},
      inventory,catalog,rejectSynthetic:true,ready14,original16,lowMemory});
    if(original16)for(const row of smallRows){
      const defaults=structuredClone(catalog.strategies.find(r=>r.id===row.strategyId).defaultConfig);
      for(const field of common)defaults[field]=config[field];
      assert.equal(pairConfigHash(defaults),row.pairConfigHash,row.strategyId+' 短测和拟提交的参数不符');
    }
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
  const summary={strategyIds:ids,ready:inputs.length,scope:name,maxConcurrency:submission.maxConcurrency,contractVersion:spec.contractVersion,smallBatchId,
    ...(original16&&smallRows?{smallReceipts:smallRows}:{}),
    ...(lowMemory?{lowMemory:service.lowMemory,batchConcurrency:service.batchConcurrency,heapLimitBytes:service.heapLimitBytes}:{}),
    smallVerified:smallRows?.length,duplicateBatchId:duplicate?.batchId,requiresSmallBatch:full&&!smallBatchId,
    coverageOnly:true,snapshots:Object.fromEntries(inputs.map(row=>[row.strategyId,row.snapshotId]))};
  return {catalog,inventory,submission,summary};
}

function checkParams(config,expected,description){
  for(const field of new Set([...Object.keys(expected),...Object.keys(config)])){
    assert.ok(isDeepStrictEqual(config[field],expected[field]),description+' 参数不符 '+field);
  }
}

// 读回展示报告与数据库独立记录。低内存部署写出的紧凑 JSON 与入库指纹同口径，
// 整份成交及日账本以流式散列核对，不在 2 GB 服务器重复展开完整报告。
async function readBackReport(request,row,lowMemory){
  const route=api+'runs/'+row.runId;
  const r=await request(route+'/summary');
  assert.ok(r.status==='succeeded'&&r.runId===row.runId&&r.strategy?.id===row.strategyId,'报告身份错误');
  assert.equal(r.configHash,row.configHash,'报告参数指纹不符');
  checkParams(r.config,row.config,'报告');
  assert.equal(row.strategyVersion,r.config.strategy.version,'归档策略版本不符');
  assert.equal(row.variant,r.config.strategy.variant,'归档策略口径不符');
  assert.deepEqual(r.provenance,row.provenance,'报告来源不符');
  assert.match(r.provenance.formulaSha256,sha256,'缺少公式指纹');
  const hashes=r.provenance.codeHashes;
  assert.ok(hashes&&Object.keys(hashes).length&&Object.values(hashes).every(h=>sha256.test(h)),'缺少运行代码指纹');
  assert.deepEqual(r.checks,row.checks,'报告账户核验不符');
  assert.deepEqual(r.metrics,row.metrics,'报告统计不符');
  assert.deepEqual(r.corporateActions?.fractionalAllocation,row.fractionalAllocation,'报告零碎股不符');
  assert.deepEqual([r.actualRange.start,r.actualRange.end,r.observations],[row.start,row.end,row.observations],'报告区间不符');
  assert.ok(r.counts?.daily===row.observations&&r.series.length===row.observations+1,'报告净值天数不符');
  assert.ok(r.series[0].isInitial&&r.series[0].nav===1&&r.series[1].date===row.start&&r.series.at(-1).date===row.end,'报告净值首尾不符');
  for(const [i,p] of r.series.entries()){
    assert.ok(Number.isFinite(p.nav)&&p.nav>0&&Number.isFinite(p.benchmarkNav)&&p.benchmarkNav>0,'报告净值无效');
    if(i)assert.ok(r.series[i-1].date<p.date&&!p.isInitial,'报告净值日期重复或倒序');
  }
  const cash=r.finalAccount,fees=r.fees;
  const cents=n=>Math.round(n*100);
  assert.ok([cash.cash,cash.marketValue,cash.dividendsReceivable,cash.equity].every(v=>Number.isFinite(v)&&v>=0),'报告现金或资产无效');
  assert.equal(cents(cash.equity),cents(cash.cash)+cents(cash.marketValue)+cents(cash.dividendsReceivable),'报告资产不平');
  assert.equal(cents(cash.equity),cents(r.series.at(-1).nav*row.initialCash),'报告期末净值不符');
  assert.deepEqual(fees,row.fees,'报告费用不符');
  const fields=['commission','stampDuty','transferFee','accountingFees','slippageImpact','dividendTax','totalCashCharges'];
  assert.ok(fields.every(k=>Number.isFinite(fees[k])&&fees[k]>=0),'报告费用无效');
  assert.equal(cents(fees.accountingFees),cents(fees.commission)+cents(fees.stampDuty)+cents(fees.transferFee),'报告现金费用不平');
  assert.equal(cents(fees.totalCashCharges),cents(fees.accountingFees)+cents(fees.dividendTax),'报告合计扣费不平');
  const count=r.counts.fills;
  assert.ok(Number.isSafeInteger(count)&&count>=0&&r.fills.length===Math.min(count,200),'报告成交数量不符');
  assert.ok(r.fills.every(f=>f.signalDate<f.date&&f.date>=row.start&&f.date<=row.end&&f.price>0&&Number.isInteger(f.quantity)&&f.quantity>0),'报告成交时序或量价异常');
  if(count<=200)for(const key of fields.slice(0,5)){
    assert.equal(r.fills.reduce((s,f)=>s+cents(f[key]),0),cents(fees[key]),'逐笔费用不符 '+key);
  }
  assert.match(row.reportHash,sha256,'缺少完整报告指纹');
  if(lowMemory)assert.equal(await request(route+'/export'),row.reportHash,'完整报告与归档指纹不符');
  return {reportHash:row.reportHash,formulaSha256:r.provenance.formulaSha256,codeSetSha256:digest(hashes),
    pairConfigHash:pairConfigHash(r.config),version:row.strategyVersion,variant:row.variant,
    fills:count,summaryFillsChecked:r.fills.length,exportHashChecked:lowMemory,fees,finalCash:cash.cash,finalEquity:cash.equity,finalNav:r.series.at(-1).nav};
}

export function checkPair(shortReceipts,fullReceipts){
  for(const receipts of [shortReceipts,fullReceipts])
    assert.deepEqual(receipts.map(r=>r.strategyId).sort(),[...ORIGINAL_16_IDS].sort(),'短测与全期须分别覆盖原16条');
  const shortById=new Map(shortReceipts.map(r=>[r.strategyId,r]));
  assert.equal(new Set([...shortReceipts,...fullReceipts].map(r=>r.runId)).size,32,'短测和全期运行 ID 重复');
  for(const row of fullReceipts){
    const short=shortById.get(row.strategyId);
    assert.ok(short&&short.observations===4&&row.observations===727,'短测和全期策略或区间不符');
    for(const key of ['engine','snapshotId','universeId','formulaSha256','codeSetSha256','pairConfigHash','version','variant','rebalanceEveryTradingDays'])
      assert.equal(row[key],short[key],row.strategyId+' 短测与全期不一致 '+key);
  }
}

export async function auditThreeYearBatch({request,batchId,expected,submission,catalog,inventory,rejectSynthetic=false,ready14=false,original16=false,lowMemory=false}){
  const {fixed}=batchScope({ready14,original16,lowMemory});
  if(original16)checkRange(expected);
  assert.match(batchId,uuid,'批次 ID 无效');
  const batch=await request(api+'batches/'+batchId);
  assert.equal(batch.batchId,batchId,'返回了其他批次');
  assert.equal(batch.mode,'parallel','非并行批次');
  if(lowMemory||original16)assert.equal(batch.concurrency,1,'本次验收要求原批次仅有一个执行槽位');
  const failed=batch.items.filter(item=>item.status!=='succeeded'||item.error||item.errorCode||item.database?.status!=='saved');
  assert.ok(batch.status==='succeeded'&&!failed.length,
    [batch.status,batch.pauseCode,batch.message,...failed.map(item=>[item.strategyId,item.status,item.errorCode,item.error,item.database?.status].filter(Boolean).join(' '))].filter(Boolean).join(' / '));
  catalog??=await request(api+'strategies');
  inventory??=await request(api+'three-year-inputs');
  const ids=checkCatalog(catalog,ready14,original16);
  assert.deepEqual(batch.items.map(item=>item.strategyId).sort(),ids,'批次与策略目录不一致');
  const inputs=selectedInputs(inventory,ids,fixed);
  if(original16)assert.deepEqual(inventory.requestedRange,{start:FULL.start,end:FULL.end},'服务未核对完整三年输入');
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
      if(fixed||start===FULL.start&&end===FULL.end)assert.equal(input.ready,true,'未通过三年输入覆盖检查');
      if(original16)checkOriginalInput(config,input);
      checkSinaResearchInput(config,input);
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
      if(original16)assert.deepEqual(job.codeHashes,row.provenance.codeHashes,'任务与归档代码版本不符');
      for(const name of ['cashLedger','portfolioValuation','realizedAndOpenPnl','nonnegativeCash','allSignalsBeforeFills'])assert.equal(row.checks?.[name],true,'账户核验失败 '+name);
      assert.ok(!Object.values(row.checks).includes(false),'归档存在失败核验');
      const allocation=row.fractionalAllocation;
      assert.equal(allocation?.policy,fractionalSharePolicy,'归档零碎股口径不符');
      assert.ok(Number.isInteger(allocation.count)&&allocation.count>=0&&
        [allocation.discardedFractionalQuantity,allocation.estimatedValueDifference].every(n=>Number.isFinite(n)&&n>=0),'缺少零碎股披露');
      if(fractionalSharePolicy==='block'||allocation.count===0){
        assert.deepEqual([allocation.count,allocation.discardedFractionalQuantity,allocation.estimatedValueDifference],[0,0,0],'零碎股披露与口径不符');
      }
      const details=original16?await readBackReport(request,row,lowMemory):{};
      rows.push({strategyId,runId,engine,id,snapshotId:row.snapshotId,configHash,universeId:row.universeId,observations,...details,
        start:row.start,end:row.end,rebalanceEveryTradingDays:config.portfolio.rebalanceEveryTradingDays,
        fractionalSharePolicy,fractionalAllocation:allocation});
    }catch(error){errors.push(strategyId+' '+error.message);}
  }
  if(errors.length)throw Object.assign(Error(errors.join('\n')),{errors,verified:rows});
  return rows;
}
