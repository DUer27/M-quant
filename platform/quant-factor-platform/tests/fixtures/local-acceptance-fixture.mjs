import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {writeLongSnapshotFixture} from './long-snapshot-fixture.mjs';
import {POOL_STRATEGIES,POOL_VARIANT} from '../../backtest/pool-strategies.mjs';
import {DAILY_STRATEGY_SPECS} from '../../backtest/spec.mjs';

const digest=value=>createHash('sha256').update(value).digest('hex');

// 新浪研究版使用下一交易日可见的合成资金，不沿用原版的当日截面。
function applySyntheticSinaTiming(snapshot,spec){
  snapshot.sourceScriptSha256=snapshot.sourceFiles[0].sha256;
  Object.assign(snapshot.inputEvidence.sinaResearchFlow,{
    originalId:spec.parentId,joinQuantEquivalenceVerified:false,denominator:'r0+r1+r2+r3',
    provider:'Sina.MoneyFlow.ssl_qsfx_lscjfb',researchOnly:true,lagTradingDays:1,publicationTimeVerified:false,
    gapDate:'2024-07-16',gapWindows:{'2024-07-16':300,'2024-07-17':300,'2024-07-18':300,'2024-07-19':299,
      '2024-07-22':299,'2024-08-02':1,'2024-08-05':1},
  });
  const days=Object.keys(snapshot.factorSnapshots);
  for(const [i,observationDate] of days.entries()){
    const factor=snapshot.factorSnapshots[observationDate],decisionDate=days[i+1]??null;
    const asOf=decisionDate?decisionDate+'T18:30:00+08:00':null;
    Object.assign(factor,{observationDate,decisionDate,asOf,sourceVersion:snapshot.sourceFiles[0].sha256});
    if(!decisionDate){
      factor.skipReason='no_next_decision_session';
      factor.rows=[];
      factor.excluded=factor.members.map(code=>({code,reason:factor.skipReason}));
    }else for(const row of factor.rows)row.availableAt=asOf;
  }
}

// 只写入调用者给定的临时目录。所有行情、成分和财务/资金因子均为合成测试数据。
export function writeLocalAcceptanceFixture(root){
  const {calendar}=writeLongSnapshotFixture(root,{symbolCount:501,calendarEnd:'2023-01-20'});
  const manifestFile=join(root,'outputs/long-backtest/latest-snapshot.json');
  const manifest=JSON.parse(readFileSync(manifestFile,'utf8'));writeFileSync(manifestFile,JSON.stringify({...manifest,universe:{id:'all_a'}}));
  const days=calendar.filter(date=>date>='2022-12-30'),period={start:'2023-01-03',end:'2023-01-20'};
  for(const spec of POOL_STRATEGIES){
    const codes=Array.from({length:spec.universe==='csi500'?500:300},(_,i)=>String(600000+i));
    const sourceFiles=[{file:spec.source,sha256:digest('synthetic-test-only:'+spec.id)}];
    const snapshot={schema:'pool-backtest-snapshot.v1',strategyId:spec.id,variant:spec.variant||POOL_VARIANT,period,calendar:days,
      universe:{id:spec.universe,membership:spec.mode==='lcr_pool_dynamic'?'last_observed_historical_slice':spec.universe==='fixed_research'?'fixed_research_hindsight':'point_in_time'},
      sourceFiles,sourceScriptSha256:digest('synthetic-factors:'+spec.id),sourcePolicy:'全部为隔离验收合成输入，不是真实历史数据，不作为策略业绩发布',
      inputEvidence:Object.fromEntries((spec.requiredEvidence||[]).map(key=>[key,{verified:true,sourceFiles,scope:'synthetic_fixture_only'}])),
      benchmark:{id:spec.benchmarkId||'000905.XSHG',rows:days.map(date=>({date,close:5000}))},
      stocks:Object.fromEntries(codes.map(code=>[code,{name:'隔离合成证券',security:'sh.'+code,exchange:'sh',ipoDate:'2000-01-01',outDate:null,adjustments:[],dividends:[],
        bars:days.map(date=>({date,code,open:10,high:10.2,low:9.8,close:10,preclose:10,volume:1e8,amount:1e9,adjustflag:'3',tradestatus:'1',isST:'0',listedSessions:1000,limitUp:11,limitDown:9,ruleEvidence:'synthetic-test-only',ruleAvailableAt:date+'T09:00:00+08:00'}))}])),
      factorSnapshots:Object.fromEntries(days.filter(date=>date>=period.start).map(date=>[date,{asOf:date+'T18:30:00+08:00',sourceVersion:'synthetic-test-only',membershipAvailableAt:date+'T15:00:00+08:00',membershipSource:'synthetic-test-only',members:codes,excluded:[],
        rows:codes.map((code,i)=>({code,marketRegime:'low_volatility',marketCapBucket:['large_cap','mid_cap','small_cap'][i%3],dataAsOf:date+'T15:00:00+08:00',availableAt:date+'T18:30:00+08:00',
          values:{close:10,money:1e9,money_ma_20:1e9+i,...Object.fromEntries(Object.keys(spec.factors).map(key=>[key,key==='capital_source_count'?3:key==='capital_overheat_risk'?.3:key==='kline_event_score'?1:.9-i/(codes.length*3)]))}}))}]))};
    if(spec.sinaResearch)applySyntheticSinaTiming(snapshot,spec);
    const bytes=JSON.stringify(snapshot),snapshotId=digest(bytes),directory=join(root,'outputs/pool-backtest/inputs',spec.id);mkdirSync(directory,{recursive:true});
    writeFileSync(join(directory,snapshotId+'.json'),bytes);writeFileSync(join(directory,'latest.json'),JSON.stringify({strategyId:spec.id,snapshotId,period,stocks:codes.length,scope:'synthetic_fixture_only'}));
  }
  return {period,calendar,strategyIds:[...DAILY_STRATEGY_SPECS,...POOL_STRATEGIES].map(row=>row.id),scope:'synthetic_fixture_only'};
}
