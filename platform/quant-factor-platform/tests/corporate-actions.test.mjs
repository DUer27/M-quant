import test from 'node:test';
import assert from 'node:assert/strict';
import {serialize,deserialize} from 'node:v8';
import {prepareCorporateActions,CorporateActionLedger} from '../backtest/corporate-actions.mjs';
import {accountSteps,tradeQuantity} from '../backtest/account-engine.mjs';

// 以下均为明确的合成测试数据，不写入生产行情，不作为真实策略业绩。
const calendar=['2026-11-02','2026-11-03','2026-11-04','2026-11-05','2026-11-06','2026-11-09','2026-11-10'];
const baseRow={code:'sh.600000',dividRegistDate:'2026-11-04',dividOperateDate:'2026-11-05',
  dividPayDate:'2026-11-09',dividStockMarketDate:'',dividCashPsBeforeTax:'0.2',dividStocksPs:'0',dividReserveToStockPs:'',dividCashPsAfterTax:'0.18或0.2'};
function source(rows=[{...baseRow}]){return {'600000':{name:'合成测试证券',security:'sh.600000',dividends:rows,
  adjustments:[{code:'sh.600000',dividOperateDate:'2026-11-05',backAdjustFactor:'1.02'}]}};}
function run({rows=[{...baseRow}],end='2026-11-10',postPrice=9.8,taxRate=0,select=()=>['600000'],initialCash=10000,fractionalSharePolicy='block',resumable=false}={}){
  const stocks=source(rows),prepared=prepareCorporateActions(stocks,calendar,'2026-11-03',end);
  const bars=Object.fromEntries(calendar.map(date=>[date,{date,open:date<'2026-11-05'?10:postPrice,high:10,low:postPrice,
    close:date<'2026-11-05'?10:postPrice,preclose:date<'2026-11-05'?10:postPrice,volume:1e9,amount:1e10,tradestatus:'1',isST:'0'}]));
  const data={dates:calendar.filter(d=>d>='2026-11-03'&&d<=end),baseDate:calendar[0],historyDates:calendar,
    bars:{'600000':bars},benchmark:Object.fromEntries(calendar.map(d=>[d,100])),corporateSchedule:prepared.schedule,audit:prepared.audit};
  const options={snapshot:{stocks},data,config:{start:'2026-11-03',end,initialCash,corporateActions:{cashTaxRate:taxRate,fractionalSharePolicy}},
    strategy:{id:'synthetic_test',name:'合成测试',symbols:['600000']},portfolio:{targetExposure:1,maxSingleWeight:1,rebalanceEveryTradingDays:1},
    rules:{minimumCommission:0,commissionRate:0,stampDutySellRate:0,transferRate:0,slippageBps:0},signalMode:'previous_close'};
  if(resumable){let checkpoint=null,result;for(const date of data.dates){const iterator=accountSteps({...options,resumeState:checkpoint,stopAfterDate:date});let step=iterator.next();while(!step.done)step=iterator.next({status:'signals_ready',selectedCodes:select(step.value.date)});result=step.value;checkpoint=deserialize(serialize(result.checkpoint));}return result.report;}
  const iterator=accountSteps(options);
  let step=iterator.next();while(!step.done)step=iterator.next({status:'signals_ready',selectedCodes:select(step.value.date)});
  return step.value;
}

test('规范化同一分红七次重复只保留一次，保留去重计数',()=>{
  const data=prepareCorporateActions(source(Array.from({length:7},()=>({...baseRow}))),calendar,'2026-11-03','2026-11-10');
  assert.equal(data.actions.length,1);assert.equal(data.audit.duplicatesRemoved,6);assert.equal(data.audit.unsupported.length,0);
});

test('逐日恢复保留登记日、已平仓周期和送转批次引用，不重复发红利或释放锁定',()=>{
  const cases=[{}, {select:day=>day<'2026-11-04'?['600000']:[]}, {rows:[{...baseRow,dividCashPsBeforeTax:'',dividStocksPs:'.25',dividStockMarketDate:'2026-11-09'}],postPrice:8,select:day=>day<'2026-11-05'?['600000']:[]}, {rows:[{...baseRow,dividStocksPs:'.0003',dividStockMarketDate:'2026-11-09'}],fractionalSharePolicy:'floor_with_audit'}];
  for(const options of cases){const batch=run(options),stepped=run({...options,resumable:true});for(const key of ['daily','fills','orders','events','closedPositions','corporateActions','finalAccount'])assert.deepEqual(stepped[key],batch[key],key);}
});
test('同一证券同一除权日的金额或日期冲突必须阻断',()=>{
  for(const patch of [{dividCashPsBeforeTax:'0.3'},{dividPayDate:'2026-11-10'},{dividRegistDate:'2026-11-03'}])
    assert.throws(()=>prepareCorporateActions(source([{...baseRow},{...baseRow,...patch}]),calendar,'2026-11-03','2026-11-10'),e=>e.code==='CORPORATE_ACTION_CONFLICT');
});
test('负金额和非数值不被静默解释为零',()=>{
  for(const value of ['-0.2','N/A','abc','1e309','1e-400','Infinity','NaN','1e','0x10'])assert.throws(()=>run({rows:[{...baseRow,dividCashPsBeforeTax:value}]}),/公司行动数值无效/);
});

test('Decimal科学计数法与相同普通小数完全等价，不重复入账或改金额',()=>{
  const ordinary=run(),scientific=run({rows:[{...baseRow,dividCashPsBeforeTax:'2e-1',dividStocksPs:'0E+1'}]});
  assert.deepEqual(scientific.daily,ordinary.daily);assert.deepEqual(scientific.corporateActions,ordinary.corporateActions);
  const prepared=prepareCorporateActions(source([{...baseRow,dividCashPsBeforeTax:'1E+1'},{...baseRow,dividCashPsBeforeTax:'10'}]),calendar,'2026-11-03','2026-11-10');
  assert.equal(prepared.actions[0].cashPerShare,10);assert.equal(prepared.actions.length,1);assert.equal(prepared.audit.duplicatesRemoved,1);
});
test('登记日持仓在除息日形成应收，到账前不可用但计入资产',()=>{
  const r=run(),ex=r.daily.find(d=>d.date==='2026-11-05'),paid=r.daily.find(d=>d.date==='2026-11-09');
  assert.equal(ex.cash,0);assert.equal(ex.dividendsReceivable,200);assert.equal(ex.equity,10000);
  assert.equal(paid.cash,200);assert.equal(paid.dividendsReceivable,0);assert.equal(paid.equity,10000);
  assert.equal(r.corporateActions.grossDividends,200);assert.equal(r.checks.dailyPnlBalance,true);
});
test('重复源数据不重复发钱，重复执行结果可复现',()=>{
  const a=run(),b=run({rows:Array.from({length:3},()=>({...baseRow}))});
  assert.deepEqual(a.daily,b.daily);assert.equal(b.corporateActions.dividendsPaid,200);assert.deepEqual(run().daily,a.daily);
});
test('登记日卖出后不享有分红，除权日买入也不享有分红',()=>{
  const sold=run({select:day=>day<'2026-11-03'?['600000']:[]});assert.equal(sold.corporateActions.grossDividends,0);
  const late=run({select:day=>day<'2026-11-04'?[]:['600000']});assert.equal(late.corporateActions.grossDividends,0);
});
test('登记日当天买入计入收盘资格',()=>{
  const r=run({select:day=>day<'2026-11-03'?[]:['600000']});assert.equal(r.fills[0].date,'2026-11-04');assert.equal(r.corporateActions.grossDividends,200);
});
test('除权日卖出仍保留此前登记的红利，平仓损益包括红利',()=>{
  const r=run({select:day=>day<'2026-11-04'?['600000']:[]});
  assert.equal(r.fills.find(f=>f.side==='sell').date,'2026-11-05');assert.equal(r.corporateActions.dividendsPaid,200);
  assert.equal(r.closedPositions.length,1);assert.equal(r.closedPositions[0].netPnl,0);assert.equal(r.finalAccount.equity,10000);
});
test('回测结束尚未派发的红利保留应收，不冒充可用现金',()=>{
  const r=run({end:'2026-11-06'});assert.equal(r.finalAccount.cash,0);assert.equal(r.finalAccount.dividendsReceivable,200);
  assert.equal(r.finalAccount.equity,10000);assert.equal(r.corporateActions.dividendsPaid,0);
});
test('显式固定红利税率只扣一次，不猜测来源中的或字税率',()=>{
  const r=run({taxRate:.1});assert.equal(r.corporateActions.dividendTax,20);assert.equal(r.finalAccount.equity,9980);
  assert.equal(r.finalAccount.cash,180);assert.equal(r.fees.dividendTax,20);assert.match(r.corporateActions.taxNotice,/未实现按持有期补税/);
});
test('非法红利税率拒绝执行',()=>{for(const cashTaxRate of [-.1,1.1,NaN])assert.throws(()=>run({taxRate:cashTaxRate}),/公司行动规则配置无效/);});
test('送转保持总成本，上市日前锁定新增股，上市后可整笔卖出零股余数',()=>{
  const rows=[{...baseRow,dividCashPsBeforeTax:'',dividStocksPs:'0.25',dividStockMarketDate:'2026-11-09'}];
  const r=run({rows,postPrice:8,select:day=>day<'2026-11-05'?['600000']:[]});
  const ex=r.daily.find(d=>d.date==='2026-11-05');assert.equal(ex.holdings[0].quantity,1250);assert.equal(ex.holdings[0].cost,10000);
  assert.equal(ex.holdings[0].pendingBonusQuantity,250);assert.equal(ex.holdings[0].sellable,1000);assert.equal(ex.equity,10000);
  const sells=r.fills.filter(f=>f.side==='sell');assert.equal(sells[0].quantity,1000);assert.equal(sells[1].quantity,250);
  assert.equal(sells[1].date,'2026-11-09');assert.equal(r.finalAccount.equity,10000);assert.equal(r.openPositions.length,0);
});
test('转增比例与送股比例合并一次，现金红利只按登记日原股数计算',()=>{
  const r=run({rows:[{...baseRow,dividStocksPs:'.1',dividReserveToStockPs:'.15',dividStockMarketDate:'2026-11-09'}],postPrice:7.84});
  assert.equal(r.corporateActions.grossDividends,200);assert.equal(r.daily.find(d=>d.date==='2026-11-05').holdings[0].quantity,1250);
});
test('登记结算零碎股未明确时阻断，不擅自向下取整',()=>{
  assert.throws(()=>run({rows:[{...baseRow,dividStocksPs:'.0003',dividStockMarketDate:'2026-11-09'}]}),e=>e.code==='FRACTIONAL_SHARE_REQUIRED');
});

test('显式零碎股近似按整数股入账，披露小数和估值差且保持成本及T+1账务平衡',()=>{
  const rows=[{...baseRow,dividCashPsBeforeTax:'0',dividStocksPs:'.2503',dividStockMarketDate:'2026-11-09'}];
  const r=run({rows,postPrice:8,fractionalSharePolicy:'floor_with_audit',select:day=>day<'2026-11-05'?['600000']:[]});
  const ex=r.daily.find(d=>d.date==='2026-11-05');
  assert.equal(ex.holdings[0].quantity,1250);assert.equal(ex.holdings[0].pendingBonusQuantity,250);assert.equal(ex.holdings[0].cost,10000);
  assert.equal(r.finalAccount.equity,10000);assert.equal(r.checks.dailyPnlBalance,true);
  const a=r.corporateActionLedger.find(row=>row.phase==='fractional_allocation');
  assert.equal(a.theoreticalBonusQuantity,250.3);assert.equal(a.allocatedBonusQuantity,250);assert.equal(a.discardedFractionalQuantity,.3);
  assert.equal(a.estimatedValueDifference,2.4);assert.equal(a.valuationPrice,8);assert.equal(a.valuationUsedForTrading,false);
  assert.equal(a.cashDelta,0);assert.equal(a.incomeDelta,0);assert.equal(r.corporateActions.grossDividends,0);
  assert.equal(r.corporateActions.fractionalAllocation.count,1);assert.match(r.corporateActions.fractionalAllocation.notice,/回测近似/);
  assert.equal(r.fills.filter(f=>f.side==='sell').at(-1).date,'2026-11-09');
});

test('不足一股全部舍去时不创造股票、成本或补偿现金，整数事件不受新口径影响',()=>{
  const small=run({rows:[{...baseRow,dividCashPsBeforeTax:'0',dividStocksPs:'.0003',dividStockMarketDate:'2026-11-09'}],postPrice:10,fractionalSharePolicy:'floor_with_audit'});
  assert.equal(small.daily.find(d=>d.date==='2026-11-05').holdings[0].quantity,1000);
  assert.equal(small.finalAccount.equity,10000);assert.equal(small.corporateActions.fractionalAllocation.discardedFractionalQuantity,.3);
  assert.equal(small.corporateActions.fractionalAllocation.estimatedValueDifference,3);
  const rows=[{...baseRow,dividStocksPs:'.25',dividStockMarketDate:'2026-11-09'}];
  const strict=run({rows,postPrice:7.84}),floor=run({rows,postPrice:7.84,fractionalSharePolicy:'floor_with_audit'});
  assert.deepEqual(floor.daily,strict.daily);assert.equal(floor.corporateActions.fractionalAllocation.count,0);
});

test('零碎股近似没有有效估值价格时继续阻断，不伪造零估值差',()=>{
  const prepared=prepareCorporateActions(source([{...baseRow,dividStocksPs:'.0003',dividStockMarketDate:'2026-11-09'}]),calendar,'2026-11-03','2026-11-10');
  const positions={'600000':{lots:[{quantity:1000,cost:1000000,date:'2026-11-03'}],cycle:{income:0}}};
  const ledger=new CorporateActionLedger({schedule:prepared.schedule,positions,settings:{fractionalSharePolicy:'floor_with_audit'},log:()=>{}});
  ledger.capture('2026-11-04');assert.throws(()=>ledger.process('2026-11-05'),/有效收盘价/);
});
test('送转上市日期缺失或现金派发日期缺失时，持仓阻断',()=>{
  for(const patch of [{dividPayDate:''},{dividStocksPs:'.2',dividStockMarketDate:''}])assert.throws(()=>run({rows:[{...baseRow,...patch}]}),e=>e.code==='CORPORATE_ACTION_REQUIRED');
});
test('只有除权因子没有明细时继续保护持仓，不按因子比值编造金额',()=>{
  assert.throws(()=>run({rows:[]}),/缺少可核对/);
  assert.equal(run({rows:[],select:()=>[]}).status,'succeeded');
});

test('来源明确标记的特殊权益不得被普通分红数字覆盖，实际持仓继续阻断',()=>{
  const rows=[{...baseRow,unsupportedReason:'定向重整权益尚未按实际流通股东核验'}];
  assert.throws(()=>run({rows}),/定向重整权益/);
  assert.equal(run({rows,select:()=>[]}).status,'succeeded');
});
test('已知事件但登记日在回测前，不向区间新买入股票发放红利',()=>{
  const r=run({rows:[{...baseRow,dividRegistDate:'2026-11-02'}]});assert.equal(r.corporateActions.grossDividends,0);
});
test('送转来源的整数零股可一次性清仓，不允许随意买入零股',()=>{
  assert.equal(tradeQuantity('600000',1250,'sell',1250),1250);assert.equal(tradeQuantity('600000',50,'sell',50),50);
  assert.equal(tradeQuantity('600000',50,'buy'),0);assert.equal(tradeQuantity('600000',50,'sell',1250),0);
});
test('账本同一阶段重复调用不会重复确认收入或到账',()=>{
  const p={lots:[{date:'2026-11-03',quantity:1000,cost:1000000}],cycle:{income:0}},
    schedule=prepareCorporateActions(source(),calendar,'2026-11-03','2026-11-10').schedule;
  const ledger=new CorporateActionLedger({schedule,positions:{'600000':p},log:()=>{}});
  ledger.capture('2026-11-04');ledger.capture('2026-11-04');ledger.process('2026-11-05');ledger.process('2026-11-05');
  ledger.process('2026-11-09');ledger.process('2026-11-09');assert.equal(ledger.summary().dividendsPaid,200);assert.equal(p.cycle.income,20000);
});
