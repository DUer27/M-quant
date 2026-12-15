import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPaperIntraday,validateIntradayObservation} from '../paper-intraday.mjs';

const stamp='2026-12-03T10:05:20+08:00';
const sample=(code='000001',provider='sina',time='2026-12-03T10:05:00+08:00')=>({schema:'paper.intraday-observation.v1',code,provider,source:provider+'.minute',adjust:'none',sourceTime:time,receivedAt:stamp,rows:[{time,open:10,high:11,low:9,close:10,volume_shares:1000,amount_yuan:10000,closure_verified:true}]});
async function fixture(fn){const root=mkdtempSync(join(tmpdir(),'paper-intraday-')),write=(file,value)=>{const path=join(root,file);mkdirSync(join(path,'..'),{recursive:true});writeFileSync(path,JSON.stringify(value));};write('platform/quant-factor-platform/config/stock-library.json',{version:4,stocks:[{code:'000001'},{code:'600036'},{code:'600519'}]});let clock=new Date(stamp);try{return await fn({root,write,now:()=>clock,advance:ms=>clock=new Date(+clock+ms)});}finally{rmSync(root,{recursive:true,force:true});}}

test('minute validation rejects wrong sources, units, old days, future labels, order/conflicts and invalid prices',()=>{
  for(const change of [v=>v.source='tdx.local.minute',v=>v.adjust='qfq',v=>v.code='600036',v=>v.receivedAt='2026-12-02T10:05:20+08:00',v=>v.rows[0].time='2026-12-03T10:06:00+08:00',v=>v.rows.push({...v.rows[0]}),v=>v.rows[0].amount_yuan=-1,v=>v.rows[0].high=9]){const value=sample();change(value);assert.throws(()=>validateIntradayObservation(value,{code:'000001',provider:'sina',now:new Date(stamp)}));}
  const valid=validateIntradayObservation(sample(),{code:'000001',provider:'sina',now:new Date(stamp)});assert.equal(valid.closureVerified,false);assert.equal(valid.rows[0].closure_verified,false);
});
test('fresh collector cache is reused without network or touching historical/account paths',()=>fixture(async f=>{
  const s=sample();f.write('outputs/live-market-data/intraday-trial/minute-cache/000001.json',{data:{code:s.code,source:s.source,adjust:s.adjust,source_time:s.sourceTime,rows:s.rows},received_at:s.receivedAt});
  let calls=0;const api=createPaperIntraday({...f,projectRoot:f.root,fetchMinute:async()=>{calls++;return s;}});const value=await api.refresh('000001');assert.equal(calls,0);assert.equal(value.data.rows.length,1);assert.equal(value.ageSeconds,20);assert.equal(existsSync(join(f.root,'outputs/live-market-data/providers/paper-intraday')),false);
}));
test('single-symbol fetch is deduplicated with cooldown and failure preserves same-day data',()=>fixture(async f=>{
  let calls=0,fail=false,resolve;const api=createPaperIntraday({...f,projectRoot:f.root,fetchMinute:()=>{calls++;return fail?Promise.reject(Error('offline')):new Promise(r=>resolve=r);}});
  const a=api.refresh('000001'),b=api.refresh('000001');await Promise.resolve();assert.equal(calls,1);assert.equal(api.status('000001').state,'running');resolve(sample());const [first,second]=await Promise.all([a,b]);assert.equal(first.state,'available');assert.deepEqual(first,second);await api.refresh('000001');assert.equal(calls,1);
  const file=join(f.root,'outputs/live-market-data/providers/paper-intraday/sina/000001.json'),before=readFileSync(file);f.advance(61000);fail=true;const failed=await api.refresh('000001');assert.equal(failed.state,'failed');assert.equal(failed.data.sourceTime,sample().sourceTime);assert.deepEqual(readFileSync(file),before);await api.refresh('000001');assert.equal(calls,2);
}));
test('invalid symbols/providers never fetch; shared stale days never become today',()=>fixture(async f=>{
  let calls=0;const api=createPaperIntraday({...f,projectRoot:f.root,fetchMinute:async()=>{calls++;return sample();}});
  for(const [code,provider]of [['../../x','sina'],['000002','sina'],['000001','tdx']])await assert.rejects(api.refresh(code,provider));assert.equal(calls,0);
  const old=sample();old.receivedAt='2026-12-02T10:05:20+08:00';old.rows[0].time=old.sourceTime='2026-12-02T10:05:00+08:00';f.write('outputs/live-market-data/providers/paper-intraday/sina/000001.json',old);assert.equal(api.status('000001').data,null);
}));
test('two active workers bound load across users; provider caches remain independent',()=>fixture(async f=>{
  const pending=[];const api=createPaperIntraday({...f,projectRoot:f.root,fetchMinute:({code,provider})=>new Promise(resolve=>pending.push(()=>resolve(sample(code,provider))))});
  const a=api.refresh('000001','sina'),b=api.refresh('000001','eastmoney');await Promise.resolve();const busy=await api.refresh('600036');assert.equal(busy.state,'busy');assert.equal(pending.length,2);for(const resolve of pending)resolve();await Promise.all([a,b]);assert.equal(api.status('000001','sina').data.source,'sina.minute');assert.equal(api.status('000001','eastmoney').data.source,'eastmoney.minute');
}));
test('regression fails safely and a new China day hides every older success',()=>fixture(async f=>{
  let value=sample();const api=createPaperIntraday({...f,projectRoot:f.root,fetchMinute:async()=>value});await api.refresh('000001');f.advance(61000);value=sample('000001','sina','2026-12-03T10:04:00+08:00');const result=await api.refresh('000001');assert.match(result.error,/倒退/);assert.equal(result.data.sourceTime,'2026-12-03T10:05:00+08:00');f.advance(86400000);assert.equal(api.status('000001').data,null);
}));

import {createMinuteCollection} from '../collection-demand.mjs';
test('two paper lanes share in-flight collection, isolate cancellation and reuse only checked data',()=>fixture(async f=>{
  let calls=0,finish,upstream;
  const fetchMinute=createMinuteCollection({projectRoot:f.root,now:f.now,fetch:({signal})=>{
    calls++;upstream=signal;return new Promise(resolve=>finish=resolve);
  }});
  const manual=createPaperIntraday({projectRoot:f.root,now:f.now,fetchMinute});
  const linked=createPaperIntraday({projectRoot:f.root,now:f.now,fetchMinute,accountScoped:true});
  const token=new AbortController();
  const a=linked.refresh('000001','sina',{signal:token.signal}),b=manual.refresh('000001');
  await Promise.resolve();assert.equal(calls,1);
  token.abort();assert.equal(upstream.aborted,false);finish(sample());
  await a;assert.equal((await b).state,'available');
  assert.equal(linked.status('000001').data.source,'sina.minute');
  assert.equal(linked.status('000001','eastmoney').data,null);
  await linked.refresh('000001');assert.equal(calls,1);
  f.advance(61000);
  const next=linked.refresh('000001');
  await Promise.resolve();assert.equal(calls,2);
  finish(sample('600036'));assert.equal((await next).state,'failed');
  assert.equal(fetchMinute.latest('000001','sina'),null);
}));
