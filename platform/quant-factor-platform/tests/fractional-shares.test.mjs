import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {defaultFractionalPolicy,bindFractionalPolicy,describeFractionalAllocation} from '../assets/fractional-shares.js';
import {prepareCorporateActions,CorporateActionLedger} from '../backtest/corporate-actions.mjs';
import {DEFAULT_BACKTEST_CONFIG} from '../backtest/spec.mjs';
import {LONG_DEFAULT_CONFIG,prepareLongConfig} from '../backtest/long-data.mjs';
import {POOL_STRATEGIES} from '../backtest/pool-strategies.mjs';
import {poolDefaultConfig,preparePoolConfig} from '../backtest/pool-data.mjs';
import {createStrategyBacktestService} from '../backtest/service.mjs';
import {writeLongSnapshotFixture} from './fixtures/long-snapshot-fixture.mjs';

const full={start:'2023-01-01',end:'2025-12-31',endPolicy:'explicit'};
const small={...full,end:'2023-01-06'};
const floor='floor_with_audit';

test('完整三年使用披露估值差的近似，短期默认严格，手动严格选择及参数指纹保留',()=>{
  assert.equal(DEFAULT_BACKTEST_CONFIG.corporateActions.fractionalSharePolicy,'block');
  assert.equal(LONG_DEFAULT_CONFIG.corporateActions.fractionalSharePolicy,floor);
  assert.equal(prepareLongConfig().config.corporateActions.fractionalSharePolicy,floor);
  for(const day of ['01','02','03']){
    assert.equal(defaultFractionalPolicy({...full,start:'2023-01-'+day}),floor);
  }
  for(const period of [small,{...full,start:'2023-01-04'},{...full,end:'2025-12-30'}]){
    assert.equal(prepareLongConfig({period}).config.corporateActions.fractionalSharePolicy,'block');
  }
  const strict=prepareLongConfig({corporateActions:{fractionalSharePolicy:'block'}});
  assert.equal(strict.config.corporateActions.fractionalSharePolicy,'block');
  assert.notEqual(strict.configHash,prepareLongConfig().configHash);
  assert.throws(()=>prepareLongConfig({corporateActions:{unknownActionPolicy:'ignore'}}),/未知公司行动/);
  for (const spec of POOL_STRATEGIES){
    const config=poolDefaultConfig(spec,full);
    assert.equal(config.corporateActions.fractionalSharePolicy,floor,spec.id);
    assert.equal(poolDefaultConfig(spec,small).corporateActions.fractionalSharePolicy,'block');
    delete config.corporateActions;
    const prepared=preparePoolConfig(config,{period:full});
    assert.equal(prepared.config.corporateActions.fractionalSharePolicy,floor);
    config.corporateActions={fractionalSharePolicy:'block'};
    assert.equal(preparePoolConfig(config,{period:full}).config.corporateActions.fractionalSharePolicy,'block');
  }
});

test('回测表单和实时对比的日期默认值随动，手动设置优先，历史记录按原始口径回显',()=>{
  let period=small;
  const select=new EventTarget(),notice={};
  const policy=bindFractionalPolicy(select,notice,()=>period);
  assert.equal(select.value,'block');
  period=full;policy.refresh();
  assert.equal(select.value,floor);assert.match(notice.textContent,/回测近似/);
  select.value='block';select.dispatchEvent(new Event('input'));
  period=small;policy.refresh();period=full;policy.refresh();
  assert.equal(select.value,'block');assert.match(notice.textContent,/严格/);
  policy.load(floor);assert.equal(select.value,floor);
  period=small;policy.refresh();assert.equal(select.value,'block');
});

// 按旧账本的 517 股、0.2 送转和 43.65 元收盘价复现。只用两日合成事件，不读取真实行情。
function historicalCase(settings,override={}){
  const calendar=['2024-06-06','2024-06-07'];
  const row={code:'sh.688543',dividRegistDate:calendar[0],dividOperateDate:calendar[1],dividStockMarketDate:calendar[1],dividReserveToStockPs:'0.2',...override};
  const {schedule}=prepareCorporateActions({'688543':{security:row.code,dividends:[row]}},calendar,...calendar);
  const positions={'688543':{lots:[{quantity:517,cost:2430550,date:'2024-06-04'}],cycle:{income:0}}};
  const ledger=new CorporateActionLedger({schedule,positions,settings,log:()=>{},valuationPrice:()=>43.65});
  ledger.capture(calendar[0]);ledger.process(calendar[1]);
  return {ledger,positions};
}

test('688543 在 2024-06-07 登记 517 股后新增 103 股，舍弃 0.4 股披露 17.46 元且持仓成本守恒',()=>{
  const settings=prepareLongConfig().config.corporateActions;
  const {ledger,positions}=historicalCase(settings);
  const entry=ledger.entries.find(item=>item.phase==='fractional_allocation');
  assert.equal(entry.code,'688543');assert.equal(entry.date,'2024-06-07');
  assert.equal(entry.theoreticalBonusQuantity,103.4);assert.equal(entry.allocatedBonusQuantity,103);
  assert.equal(entry.cashDelta,0);assert.equal(entry.incomeDelta,0);assert.equal(entry.valuationUsedForTrading,false);
  assert.equal(entry.isModelAssumption,true);
  const summary=ledger.summary().fractionalAllocation;
  assert.equal(summary.policy,floor);assert.equal(summary.count,1);
  assert.equal(summary.discardedFractionalQuantity,.4);assert.equal(summary.estimatedValueDifference,17.46);
  assert.match(describeFractionalAllocation(summary),/1 笔.*0\.4 股.*17\.46 元/);
  assert.equal(positions['688543'].lots.reduce((sum,lot)=>sum+lot.quantity,0),620);
  assert.equal(positions['688543'].lots.reduce((sum,lot)=>sum+lot.cost,0),2430550);
  assert.throws(()=>historicalCase({...settings,fractionalSharePolicy:'block'}),{code:'FRACTIONAL_SHARE_REQUIRED'});
  assert.throws(()=>historicalCase(settings,{dividStockMarketDate:''}),{code:'CORPORATE_ACTION_REQUIRED'});
});

test('只创建合成缺输入批次，检查各子任务和项目目录的冻结零碎股参数',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mquant-fractional-'));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  writeLongSnapshotFixture(root,{calendarEnd:'2023-01-10'});
  let response;
  const service=createStrategyBacktestService({projectRoot:root,getDefinitions:()=>[],
    sendJson:(_res,data,status=200)=>{response={data,status};},readJsonBody:async req=>req.body});
  async function request(path,body){
    await service({method:body?'POST':'GET',headers:{},body},{},'/strategy-backtest-api/'+path);
    return response;
  }
  const catalog=(await request('strategies')).data;
  for(const id of ['core_volume_price_trend_v1','kline_assisted_confirmation']){
    assert.equal(catalog.strategies.find(row=>row.id===id).defaultConfig.corporateActions.fractionalSharePolicy,floor);
  }
  const strategyIds=['capital_follow_v0','money_flow_kline_confirmation_v0'];
  for(const [config,expected] of [[{period:full},floor],[{period:full,corporateActions:{fractionalSharePolicy:'block'}},'block'],[{period:small},'block']]){
    const {data,status}=await request('batches',{strategyIds,config});
    assert.equal(status,202);
    assert.ok(data.items.every(item=>item.config.corporateActions.fractionalSharePolicy===expected));
    for(let i=0;i<100;i++){
      const row=(await request('batches/'+data.batchId)).data;
      if(row.status==='completed_with_errors')break;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    const saved=(await request('batches/'+data.batchId)).data;
    assert.equal(saved.status,'completed_with_errors');
    assert.ok(saved.items.every(item=>!item.runId&&item.config.corporateActions.fractionalSharePolicy===expected));
  }
});
