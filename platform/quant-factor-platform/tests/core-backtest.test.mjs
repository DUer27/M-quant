import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {readCoreSnapshot,prepareCoreConfig,validateCoreData} from '../backtest/core-data.mjs';
import {runCoreBacktest,createCoreMarketProvider} from '../backtest/core-engine.mjs';
import {createCoreBacktestService} from '../backtest/core-service.mjs';
import {boardRule,tradeQuantity} from '../backtest/account-engine.mjs';
const project=resolve(import.meta.dirname,'../../..');
const actual=readCoreSnapshot(project).snapshot;
// 测试专用裁剪副本，不写入生产快照或作为真实业绩发布。
const compact=structuredClone(actual);for(const s of Object.values(compact.stocks))s.bars=s.bars.filter(r=>r.date>='2026-10-30');
const clone=()=>structuredClone(compact),identity={runId:'unit-core',snapshotId:'unit-test-snapshot'};
const baseline=await runCoreBacktest(actual,{},identity);
function fixture(factory){const root=mkdtempSync(join(tmpdir(),'mquant-core-')),payload=JSON.stringify(compact),hash=createHash('sha256').update(payload).digest('hex'),folder=join(root,'outputs/core-backtest/snapshots',hash);mkdirSync(folder,{recursive:true});writeFileSync(join(folder,'data.json'),payload);writeFileSync(join(root,'outputs/core-backtest/latest-snapshot.json'),JSON.stringify({snapshotId:hash,sha256:hash,period:actual.period,stocks:300}));return {root,folder,controller:createCoreBacktestService({projectRoot:root,workerFactory:factory})};}
test('原核心策略真实接入300股票历史截面及共用账户，首日信号次日成交',()=>{
  assert.equal(baseline.strategy.id,'core_volume_price_trend_v1');assert.equal(baseline.strategy.variant,'historical_ohlcv_rank_v1');assert.equal(baseline.observations,20);
  assert.equal(baseline.signals.length,4);assert.ok(baseline.fills.length>0);assert.equal(baseline.signals[0].date,'2026-11-02');assert.equal(baseline.fills[0].date,'2026-11-03');
  assert.equal(baseline.dataAudit.universe,'csi300');assert.ok(baseline.fills.every(f=>f.signalDate<f.date));assert.equal(baseline.checks.cashLedger,true);assert.equal(baseline.checks.realizedAndOpenPnl,true);
});
test('重复执行原策略得到相同信号、成交、费用及净值',async()=>{const b=await runCoreBacktest(clone(),{},identity);assert.deepEqual(b.signals,baseline.signals);assert.deepEqual(b.fills,baseline.fills);assert.deepEqual(b.metrics,baseline.metrics);});
test('未来因子或价格变更不影响此前信号及成交',async()=>{const d=clone();for(const row of d.factors['2026-11-09'].rows)row.values.trend_alignment=0;
  const b=await runCoreBacktest(d,{},identity);assert.deepEqual(b.signals.filter(s=>s.date<'2026-11-09'),baseline.signals.filter(s=>s.date<'2026-11-09'));assert.deepEqual(b.fills.filter(f=>f.date<'2026-11-09'),baseline.fills.filter(f=>f.date<'2026-11-09'));
});
test('逐日历史成分不可由未来版本、缺少成员或重复成员替代',()=>{for(const mutate of [d=>d.memberships['2026-11-02'].versionDates=['2026-11-09'],d=>d.memberships['2026-11-02'].members[0].updateDate='2026-11-09',d=>d.memberships['2026-11-02'].members.pop(),d=>d.memberships['2026-11-02'].members[0]=d.memberships['2026-11-02'].members[1]]){const d=clone();mutate(d);assert.throws(()=>validateCoreData(d,prepareCoreConfig().config));}});
test('缺失因子和当日状态、权重版本不符会阻断，而非补零或移除股票',()=>{for(const mutate of [d=>d.factors['2026-11-02'].rows.pop(),d=>delete d.factors['2026-11-02'].rows[0].values.trend_alignment,d=>delete d.stocks['600000'].bars[1].tradestatus,d=>d.formula.factorWeights.trend_alignment=.99]){const d=clone();mutate(d);assert.throws(()=>validateCoreData(d,prepareCoreConfig().config));}});
test('不能跨策略、跨池、读取未收盘因子或用另一日截面',async()=>{const provider=createCoreMarketProvider(compact,identity.snapshotId),q={dataSnapshotId:identity.snapshotId,strategyId:'core_volume_price_trend_v1',universeId:'csi300',sessionDate:'2026-11-02',asOf:'2026-11-02T18:30:00+08:00',codes:compact.factors['2026-11-02'].codes};assert.equal((await provider.getFactorsAsOf(q)).rows.length,300);for(const patch of [{dataSnapshotId:'other'},{strategyId:'validation_bank_momentum_10d_v1'},{universeId:'all_a'},{asOf:'2026-11-02T15:30:00+08:00'},{codes:q.codes.slice(1)}])await assert.rejects(provider.getFactorsAsOf({...q,...patch}));});
test('实际持仓跨越未验收公司行动会停止，不发布忽略分红的净值',async()=>{const d=clone(),code=baseline.fills.find(f=>f.side==='buy').code;d.stocks[code].adjustments.push({code:d.stocks[code].security,dividOperateDate:'2026-11-04',backAdjustFactor:'1'});await assert.rejects(runCoreBacktest(d,{},identity),/实际持仓跨越/);});
test('主板、创业板与科创板使用各自交易单位和保守委托上限',()=>{assert.equal(boardRule('600000').limit,.1);assert.equal(boardRule('300760').limit,.2);assert.equal(boardRule('688041').minimum,200);assert.equal(boardRule('688041').step,1);assert.equal(boardRule('688041').maxOrder,50000);assert.equal(tradeQuantity('688041',199),0);assert.equal(tradeQuantity('688041',231),231);assert.equal(tradeQuantity('600000',231),200);assert.equal(tradeQuantity('688041',150,'sell',150),150);});
test('无对应股票池快照、越界规则、指数或预计算条件不符时保持阻断',()=>{for(const input of [{period:{end:'2026-11-30'}},{universe:{id:'all_a'}},{benchmark:{id:'000905.XSHG'}},{universe:{minListedTradingDays:0}},{strategy:{id:'capital_follow_v0'}}])assert.throws(()=>validateCoreData(actual,prepareCoreConfig(input).config));});
test('真实全月跨越中信银行分红，按登记日持仓只入账一次',()=>{const entry=baseline.corporateActionLedger.find(e=>e.code==='601998'&&e.phase==='ex');assert.equal(entry.eligibleQuantity,3600);assert.equal(entry.grossDividend,730.8);assert.equal(baseline.corporateActionLedger.filter(e=>e.code==='601998'&&e.phase==='pay').length,1);assert.equal(baseline.checks.corporateActionLedger,true);});
test('资金和费用参数会重新影响账户，原策略门槛与权重保持不变',async()=>{const b=await runCoreBacktest(clone(),{account:{initialCash:500000},costs:{commissionRate:.001}},identity);assert.equal(b.config.account.initialCash,500000);assert.notEqual(b.configHash,baseline.configHash);assert.deepEqual(b.signals.map(s=>s.selectedCodes),baseline.signals.map(s=>s.selectedCodes));assert.equal(b.checks.nonnegativeCash,true);});
test('独立后台任务保留原策略标识、快照、代码哈希和完整产物',async()=>{const f=fixture(),job=f.controller.create({});let state;const until=Date.now()+10000;do{await new Promise(r=>setTimeout(r,25));state=f.controller.get(job.runId);}while(state.status==='running'&&Date.now()<until);assert.equal(state.status,'succeeded',state.error);const r=f.controller.result(job.runId);assert.equal(r.strategy.id,'core_volume_price_trend_v1');assert.ok(r.provenance.codeHashes['account-engine.mjs']);assert.equal(r.configHash,job.configHash);assert.match(readFileSync(join(f.root,'outputs/core-backtest/runs',job.runId,'REPORT.md'),'utf8'),/核心量价策略/);});
test('快照篡改、并发、取消均不会把旧结果当作新回测成功',async()=>{const fake=new EventEmitter();fake.terminate=async()=>0;const f=fixture(()=>fake),job=f.controller.create({});assert.throws(()=>f.controller.create({}),/正在运行/);await f.controller.cancel(job.runId);assert.equal(f.controller.get(job.runId).status,'cancelled');assert.throws(()=>f.controller.result(job.runId),/未成功/);writeFileSync(join(f.folder,'data.json'),'{}');assert.throws(()=>f.controller.create({}),/SHA-256/);});
