import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {poolStrategy,SINA_RESEARCH_STRATEGIES} from '../backtest/pool-strategies.mjs';
import {readCompactPool} from '../backtest/pool-compact.mjs';
import {poolDefaultConfig,poolHash,validatePoolData} from '../backtest/pool-data.mjs';
import {runPoolBacktest} from '../backtest/pool-engine.mjs';
import {sinaSchedule} from '../backtest/sina-flow-schedule.mjs';

const gaps={'2024-07-16':300,'2024-07-17':300,'2024-07-18':300,'2024-07-19':299,
  '2024-07-22':299,'2024-08-02':1,'2024-08-05':1};
const codeSet=Array.from({length:300},(_,i)=>String(600000+i));
const calendar=[8,9,10,11,12,15,16,17,18,19,22,23,24,25].map(n=>'2024-07-'+String(n).padStart(2,'0'));
const identity={runId:'synthetic-only',snapshotId:'c'.repeat(64)};

// 全部行情由这个临时样例生成。第一只证券首次买单受阻，到缺口决策之后才可成交。
function fixture(spec=SINA_RESEARCH_STRATEGIES[0]){
  const source={file:spec.source,sha256:'a'.repeat(64)},synthetic={file:'only-a-test',sha256:'b'.repeat(64)};
  const stocks=Object.fromEntries(codeSet.map(code=>[code,{
    name:'合成单测',security:'sh.'+code,exchange:'sh',ipoDate:'2000-01-01',outDate:null,adjustments:[],dividends:[],
    bars:calendar.map(date=>({date,code,open:code==='600000'&&date>='2024-07-11'&&date<='2024-07-17'?11:10,
      close:10,preclose:10,high:11,low:9.8,volume:1e6,amount:1e7,listedSessions:1000,tradestatus:'1',isST:'0',
      adjustflag:'3',limitUp:11,limitDown:9,ruleEvidence:'synthetic',ruleAvailableAt:date+'T08:30:00+08:00'}))
  }]));
  const factorSnapshots={};
  for(let i=1;i<calendar.length;i++){
    const day=calendar[i],decision=calendar[i+1]||null,cut=decision?decision+'T18:30:00+08:00':null;
    const reason=!decision?'no_next_decision_session':gaps[day]?'sina_incomplete_five_day_window':null;
    const rows=reason?[]:codeSet.map((code,j)=>{
      const score=.95-((j+(day==='2024-07-23'?270:0))%300)/1000;
      const values={close:10,money:1e7};
      for(const key of Object.keys(spec.factors))
        values[key]=key==='capital_source_count'?3:key==='capital_overheat_risk'?1-score:score;
      return {code,values,availableAt:cut,dataAsOf:day+'T15:00:00+08:00'};
    });
    factorSnapshots[day]={observationDate:day,decisionDate:decision,asOf:cut,sourceVersion:source.sha256,
      membershipSource:'synthetic',membershipAvailableAt:day+'T15:00:00+08:00',members:[...codeSet],rows,
      ...(reason?{skipReason:reason,missingCount:gaps[day]??0}:{}),excluded:reason?codeSet.map(code=>({code,reason})):[]};
  }
  const snapshot={schema:'pool-backtest-snapshot.v1',variant:spec.variant,strategyId:spec.id,sourceScriptSha256:source.sha256,
    sourcePolicy:'仅合成单测',sourceFiles:[source,synthetic],universe:{id:'csi300',membership:'point_in_time'},stocks,
    inputEvidence:{sinaResearchFlow:{provider:'Sina.MoneyFlow.ssl_qsfx_lscjfb',researchOnly:true,lagTradingDays:1,
      originalId:spec.parentId,joinQuantEquivalenceVerified:false,denominator:'r0+r1+r2+r3',
      publicationTimeVerified:false,gapDate:'2024-07-16',gapWindows:{...gaps},verified:true,sourceFiles:[synthetic]}},
    period:{start:calendar[1],end:calendar.at(-1)},calendar,factorSnapshots,
    benchmark:{id:'000300.XSHG',rows:calendar.map(date=>({date,close:5000}))}};
  return {snapshot,config:poolDefaultConfig(spec,snapshot.period)};
}

for(const spec of SINA_RESEARCH_STRATEGIES){
  test(spec.id+' 缺资金整次跳过、不清仓、不撤销未成交委托，次次交易日才开仓',async t=>{
    const {snapshot,config}=fixture(spec);
    const data=validatePoolData(snapshot,config);
    assert.deepEqual(data.requiredDates,['2024-07-10','2024-07-24']);
    const skipped=data.audit.sinaSchedule.skipped;
    assert.deepEqual(skipped,[{observationDate:'2024-07-16',decisionDate:'2024-07-17',executionDate:'2024-07-18',
      reason:'sina_incomplete_five_day_window',missingCount:300}]);
    const root=mkdtempSync(join(tmpdir(),'mq-sina-clock-'));
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    const body=JSON.stringify(snapshot),file=join(root,'fixture.json'),snapshotId=poolHash(body);
    writeFileSync(file,body);
    const normal=await runPoolBacktest(snapshot,config,{...identity,snapshotId});
    const compact=await runPoolBacktest(readCompactPool(file,snapshotId),config,{...identity,snapshotId});
    assert.deepEqual(normal,compact);
    assert.deepEqual(normal.signals.map(s=>[s.adapter.observationDate,s.date]),[
      ['2024-07-09','2024-07-10'],['2024-07-23','2024-07-24']]);
    assert.equal(normal.fills[0].date,'2024-07-11');
    assert.ok(normal.fills.some(f=>f.code==='600000'&&f.side==='buy'&&f.date==='2024-07-18'&&f.signalDate==='2024-07-10'));
    assert.ok(normal.orders.every(o=>o.signalDate!=='2024-07-17'&&o.cancelledAt!=='2024-07-17'));
    assert.ok(normal.fills.some(f=>f.side==='sell'&&f.date==='2024-07-25'));
    assert.ok(normal.fills.every(f=>f.side!=='sell'||f.date>='2024-07-25'));
    assert.deepEqual(normal.dataAudit.sinaSchedule.skipped,skipped);
  });
  test(spec.id+' 研究版证据不能给原版放行',()=>{
    const {snapshot}=fixture(spec),parent=poolStrategy(spec.parentId),config=poolDefaultConfig(parent,snapshot.period);
    snapshot.strategyId=parent.id;snapshot.variant=config.strategy.variant;
    assert.throws(()=>validatePoolData(snapshot,config),{code:'HISTORICAL_CAPITAL_FLOW_REQUIRED'});
  });
}
test('缺口计数、资金时点、原价、成分可见性、研究标签或公式版本异常均须拦截',()=>{
  for(const alter of [
    (f,g)=>g.rows.push(f.rows[0]),(f,g)=>g.missingCount=299,(f,g)=>g.excluded[0].reason='not_verified',
    (f,g,e)=>e.gapWindows['2024-08-02']=0,(f,g,e)=>e.publicationTimeVerified=true,
    (f,g,e)=>e.lagTradingDays=0,(f,g,e)=>e.researchOnly=false,(f,g,e)=>e.provider='OTHER',
    (f,g,e)=>e.originalId='other',(f,g,e)=>e.joinQuantEquivalenceVerified=true,(f,g,e)=>e.denominator='dailyAmount',
    f=>f.skipReason='sina_incomplete_five_day_window',f=>f.sourceVersion='c'.repeat(64),
    f=>f.membershipAvailableAt=f.asOf,f=>f.decisionDate=f.observationDate,
    f=>f.rows[0].availableAt=f.observationDate+'T18:30:00+08:00',f=>f.rows[0].dataAsOf=f.asOf,
    f=>f.rows[0].values.close=10.1,f=>f.rows[0].values.money=1,
    f=>f.excluded.push({code:f.rows.pop().code,reason:'quietly_excluded'}),
  ]){
    const {snapshot,config}=fixture();
    alter(snapshot.factorSnapshots['2024-07-09'],snapshot.factorSnapshots['2024-07-16'],snapshot.inputEvidence.sinaResearchFlow);
    assert.throws(()=>validatePoolData(snapshot,config),Error,String(alter));
  }
});
test('观察日和执行日按请求内交易日计算，末尾不向后越界，停牌延长的窗口同样禁发单',()=>{
  const {snapshot,config}=fixture();
  config.period.end='2024-07-24';
  const data=validatePoolData(snapshot,config);
  assert.deepEqual(data.requiredDates,['2024-07-10']);
  assert.equal(data.audit.sinaSchedule.skipped.at(-1).reason,'no_next_execution_session');
  config.period.end='2024-07-23';
  assert.equal(validatePoolData(snapshot,config).audit.sinaSchedule.skipped.at(-1).reason,'no_next_decision_session');
  config.period.start='2024-07-10';
  assert.deepEqual(validatePoolData(snapshot,config).requiredDates,['2024-07-11']);
  const plan=sinaSchedule(snapshot,['2024-08-02','2024-08-05','2024-08-06'],5);
  assert.equal(plan.audit.skipped[0].missingCount,1);
  assert.equal(plan.byDecision.size,0);
  assert.throws(()=>sinaSchedule(snapshot,calendar,1),/5 个交易日/);
});
