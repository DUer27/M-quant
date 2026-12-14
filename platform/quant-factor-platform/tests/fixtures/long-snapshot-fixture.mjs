import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {LONG_SCHEMA} from '../../backtest/long-data.mjs';
import {FIRST_STRATEGY_SPEC} from '../../backtest/spec.mjs';

// 仅用于临时目录中的接口与UI验收：工作日历和恒定价格均为合成数据，不是策略业绩。
export function writeLongSnapshotFixture(root,{listedSessions=1000,symbolCount=1,calendarStart='2022-06-01',calendarEnd='2025-12-31'}={}){
  const directory=join(root,'outputs/long-backtest');mkdirSync(directory,{recursive:true});
  const file=join(directory,'fixture.sqlite'),db=new DatabaseSync(file);db.exec(LONG_SCHEMA);
  const calendar=[];for(let time=Date.parse(calendarStart);time<=Date.parse(calendarEnd);time+=86400000){const day=new Date(time);if(![0,6].includes(day.getUTCDay()))calendar.push(day.toISOString().slice(0,10));}
  const meta={schema:'mquant-long-snapshot.v1',strategyId:FIRST_STRATEGY_SPEC.id,variant:FIRST_STRATEGY_SPEC.variant,
    universe:{id:'all_a',membership:'point_in_time'},minListedTradingDays:126,formula:{formulaSha256:'f'.repeat(64),factorWeights:FIRST_STRATEGY_SPEC.factorWeights},
    calendarYears:Object.fromEntries([2023,2024,2025].map(year=>[year,{verified:true,source:'synthetic-test-only',sessions:calendar.filter(date=>date.startsWith(String(year))).length}])),
    evidence:Object.fromEntries(['historicalMembership','delistedCoverage','symbolHistory','corporateActions','tradingStatus','dailyPriceLimits','factorWarmup','benchmark'].map(key=>[key,{verified:true,source:'synthetic-test-only'}]))};
  const insertMeta=db.prepare('INSERT INTO meta VALUES (?,?)');for(const [key,value]of Object.entries(meta))insertMeta.run(key,JSON.stringify(value));
  const symbols=Array.from({length:symbolCount},(_,index)=>String(600000+index));
  const addSecurity=db.prepare('INSERT INTO securities VALUES (?,?,?,?,?,?)');
  for(const code of symbols)addSecurity.run(code,'合成测试证券','sh','2000-01-01',null,'synthetic-test-only');
  const addCalendar=db.prepare('INSERT INTO calendar VALUES (?)'),addBenchmark=db.prepare('INSERT INTO benchmark VALUES (?,?)'),addBar=db.prepare('INSERT INTO bars VALUES (?,?,?)'),addMember=db.prepare('INSERT INTO memberships VALUES (?,?,?,?)'),addFactor=db.prepare('INSERT INTO factors VALUES (?,?,?,?)');
  const values={volume_price_confirmation:.8,trend_alignment:.8,technical_composite:.8,kline_event_score:1,crowding_risk:.1,volume_price_divergence_risk:.1,trend_extension_risk:.1};
  db.exec('BEGIN');for(const date of calendar){
    addCalendar.run(date);addBenchmark.run(date,100);
    for(const code of symbols){
      addBar.run(date,code,JSON.stringify({code,date,open:10,high:10,low:10,close:10,preclose:10,volume:1e9,amount:1e10,adjustflag:'3',tradestatus:'1',isST:'0',listedSessions,limitUp:11,limitDown:9,ruleEvidence:'synthetic-test-only',ruleAvailableAt:date+'T09:00:00+08:00'}));
      addMember.run(date,code,date+'T15:00:00+08:00','synthetic-test-only');
      if(listedSessions>=126)addFactor.run(date,code,JSON.stringify(values),date+'T18:30:00+08:00');
    }
  }db.exec('COMMIT');db.close();
  const hash=createHash('sha256').update(readFileSync(file)).digest('hex'),snapshot=join(directory,'snapshots',hash);mkdirSync(snapshot,{recursive:true});renameSync(file,join(snapshot,'data.sqlite'));
  writeFileSync(join(directory,'latest-snapshot.json'),JSON.stringify({snapshotId:hash,sha256:hash,file:'data.sqlite'}));
  return {calendar,snapshotId:hash};
}
