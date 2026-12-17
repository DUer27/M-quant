import test from 'node:test';
import assert from 'node:assert/strict';
import {getEventListeners} from 'node:events';
import {createQuoteRouter} from '../paper-quote-router.mjs';
import {centerBatch} from './paper-quote-fixtures.mjs';

const start=Date.parse('2026-12-02T09:40:00+08:00');
const codes=['000001','600036','000002'];
const names=batch=>batch.providers.map(p=>p.provider);
function response(provider,selection,at=start,overrides={}){
  const receivedAt=new Date(at).toISOString();
  const sample=centerBatch(receivedAt).providers[provider==='sina'?0:1].data[0];
  const data=selection.map(code=>({...sample,source:provider+'.quote',code}));
  return {schema:'paper.quote-batch.v1',receivedAt,codes:selection,providers:[{provider,data,...overrides}]};
}

test('the two primaries start concurrently and fresh disagreements never trigger a third vote',async()=>{
  const resolve=new Map();
  const router=createQuoteRouter({now:()=>new Date(start),fetchProvider:(selection,{onlyProvider})=>
    new Promise(done=>resolve.set(onlyProvider,()=>done(response(onlyProvider,selection))))});
  const pending=router(codes);
  assert.deepEqual([...resolve.keys()],['sina','tencent']);
  resolve.get('tencent')();
  resolve.get('sina')();
  const b=await pending;
  assert.deepEqual(names(b),['sina','tencent']);
  assert.equal(b.managedRecovery,true);
  assert.equal(b.brokerExecutionAllowed,false);
  assert.equal(b.providers[0].receivedAt,b.receivedAt);
  const differing=createQuoteRouter({now:()=>new Date(start),fetchProvider:(selection,{onlyProvider})=>{
    const batch=response(onlyProvider,selection);
    if(onlyProvider==='sina')batch.providers[0].data[0].last+=1;
    return batch;
  }});
  assert.deepEqual(names(await differing(codes)),['sina','tencent']);
});

test('a blocked worker times out independently and leaves the healthy feed and backup intact',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const signals=new Map(),controller=new AbortController();
  const router=createQuoteRouter({now:()=>new Date(start),timeoutMs:1000,fetchProvider:(selection,{onlyProvider,signal})=>{
    signals.set(onlyProvider,signal);
    if(onlyProvider==='sina')return new Promise(()=>{});
    return response(onlyProvider,selection);
  }});
  const pending=router(codes,{signal:controller.signal,batchSize:1});
  await new Promise(resolve=>setImmediate(resolve));
  t.mock.timers.tick(999);
  assert.equal(signals.get('sina').aborted,false);
  t.mock.timers.tick(1);
  const batch=await pending;
  assert.deepEqual(names(batch),['sina','tencent','eastmoney']);
  assert.equal(batch.providers[0].error,'请求超时');
  assert.deepEqual(batch.providers.map(p=>p.data.length),[0,3,3]);
  assert.equal(signals.get('sina').aborted,true);
  assert.equal(signals.get('tencent').aborted,false);
  assert.equal(signals.get('eastmoney').aborted,false);
  assert.equal(getEventListeners(controller.signal,'abort').length,0);
});

test('fallback requests only missing or stale symbols, and its reply cannot expand that subset',async()=>{
  const calls=[];
  const router=createQuoteRouter({now:()=>new Date(start),fetchProvider:(selection,{onlyProvider})=>{
    calls.push([onlyProvider,selection]);
    const batch=response(onlyProvider,codes);
    if(onlyProvider==='sina')batch.providers[0].data.shift();
    if(onlyProvider==='tencent')batch.providers[0].data[1].source_time=new Date(start-15001).toISOString();
    return batch;
  }});
  const batch=await router(codes);
  assert.deepEqual(calls.at(-1),['eastmoney',codes.slice(0,2)]);
  assert.deepEqual(batch.providers[2].data.map(q=>q.code),codes.slice(0,2));
  const subset=await router(codes,{fallbackCodes:[codes[1],'600000']});
  assert.deepEqual(subset.providers[2].data.map(q=>q.code),[codes[1]]);
  assert.deepEqual(names(await router(codes,{fallbackCodes:[]})),['sina','tencent']);
});

test('explicit single source, disabled fallback and ended sessions never expand the request',async()=>{
  const calls=[];
  let continuous=true;
  const router=createQuoteRouter({now:()=>new Date(start),isContinuous:()=>continuous,fetchProvider:(selection,{onlyProvider})=>{
    calls.push(onlyProvider);
    if(onlyProvider==='tencent')throw Error('private diagnostics');
    return response(onlyProvider,selection);
  }});
  const one=await router(codes,{onlyProvider:'tencent'});
  assert.deepEqual(names(one),['tencent']);
  assert.doesNotMatch(JSON.stringify(one),/private/);
  assert.deepEqual(names(await router(codes,{onlyProvider:'eastmoney'})),['eastmoney']);
  assert.deepEqual(names(await router(codes,{allowFallback:false})),['sina','tencent']);
  continuous=false;
  assert.deepEqual(names(await router(codes)),['sina','tencent']);
  await assert.rejects(router(codes,{onlyProvider:'unknown'}),/来源/);
  await assert.rejects(router(['000001','000001']),/不重复/);
  await assert.rejects(router(codes,{batchSize:0}),/每批/);
  assert.deepEqual(calls,['tencent','eastmoney','sina','tencent','sina','tencent']);
});

test('all workers may fail, independently cool down, then recover without a manual restart',async()=>{
  let at=start,available=false;
  const calls=[];
  const router=createQuoteRouter({now:()=>new Date(at),fetchProvider:(selection,{onlyProvider})=>{
    calls.push(onlyProvider);
    if(!available)throw Error('offline');
    return response(onlyProvider,selection,at);
  }});
  for(let i=0;i<3;i++){
    const batch=await router(codes);
    assert.deepEqual(names(batch),['sina','tencent','eastmoney']);
    assert.ok(batch.providers.every(p=>p.error&&!p.data.length));
  }
  for(const seconds of [30,60,120,240,300,300]){
    const before=calls.length;
    at+=seconds*1000-1;
    assert.ok((await router(codes)).providers.every(p=>Date.parse(p.retryAt)===at+1));
    assert.equal(calls.length,before);
    at++;
    await router(codes);
    assert.equal(calls.length,before+3);
  }
  at+=300000;
  available=true;
  const ok=await router(codes);
  assert.deepEqual(names(ok),['sina','tencent']);
  assert.ok(ok.providers.every(p=>!p.error&&!p.retryAt&&p.data.length===codes.length));
});

test('provider 403/429 cooldown honors longer Retry-After and keeps the other pair online',async()=>{
  for(const [status,retryAfterSec] of [[403,10],[429,480]]){
    let at=start;
    const calls=[];
    const router=createQuoteRouter({now:()=>new Date(at),fetchProvider:(selection,{onlyProvider})=>{
      calls.push(onlyProvider);
      const denied=onlyProvider==='tencent'&&at===start;
      return response(onlyProvider,selection,at,denied?{data:[],httpStatus:status,retryAfterSec}:{});
    }});
    const denied=await router(codes);
    const until=start+Math.max(300,retryAfterSec)*1000;
    assert.equal(denied.providers[1].httpStatus,status);
    assert.equal(Date.parse(denied.providers[1].retryAt),until);
    at=until-1;
    const cooling=await router(codes);
    assert.deepEqual(cooling.providers.map(p=>p.data.length),[3,0,3]);
    assert.equal(Date.parse(cooling.providers[1].retryAt),until);
    assert.deepEqual(calls,['sina','tencent','eastmoney','sina','eastmoney']);
    at=until;
    assert.deepEqual(names(await router(codes)),['sina','tencent']);
  }
});

test('cancelling a batch aborts its workers without counting cancelled attempts as failures',async()=>{
  let held=true;
  const signals=[];
  const router=createQuoteRouter({now:()=>new Date(start),fetchProvider:(selection,{onlyProvider,signal})=>{
    signals.push(signal);
    if(held)return new Promise(()=>{});
    return response(onlyProvider,selection);
  }});
  for(let i=0;i<3;i++){
    const controller=new AbortController();
    const request=router(codes,{signal:controller.signal});
    controller.abort();
    await assert.rejects(request,{name:'AbortError'});
    await assert.rejects(router(codes,{signal:controller.signal}),{name:'AbortError'});
    assert.equal(getEventListeners(controller.signal,'abort').length,0);
  }
  assert.equal(signals.length,6);
  assert.ok(signals.every(s=>s.aborted));
  held=false;
  assert.deepEqual(names(await router(codes)),['sina','tencent']);
  assert.equal(signals.length,8);
});

test('partial standby responses rotate fairly and repeat once to permit a new volume interval',async()=>{
  let at=start;
  const probes=[];
  const router=createQuoteRouter({now:()=>new Date(at),fetchProvider:(selection,{onlyProvider})=>{
    if(onlyProvider==='eastmoney'){
      probes.push(selection[0]);
      return response(onlyProvider,selection.slice(0,1),at,{attempts:[{offset:0,count:1}]});
    }
    return response(onlyProvider,onlyProvider==='sina'?[]:selection,at);
  }});
  for(let i=0;i<6;i++){
    const b=await router(codes);
    assert.equal(b.providers[2].data.length,1);
    assert.equal(Date.parse(b.providers[2].data[0].source_time),at);
    at+=3000;
  }
  assert.deepEqual(probes,codes.flatMap(code=>[code,code]));
});

test('a standby connection-level retry hint without an HTTP status is respected',async()=>{
  let at=start,calls=0;
  const router=createQuoteRouter({now:()=>new Date(at),fetchProvider:(selection,{onlyProvider})=>{
    if(onlyProvider==='eastmoney'&&++calls===1)return response(onlyProvider,[],at,{error:'RemoteDisconnected',retryAfterSec:300});
    return response(onlyProvider,onlyProvider==='sina'?[]:selection,at);
  }});
  const rejected=await router(codes);
  assert.equal(rejected.providers[2].httpStatus,undefined);
  assert.equal(Date.parse(rejected.providers[2].retryAt),start+300000);
  at+=299999;
  const held=await router(codes);
  assert.deepEqual(held.providers.map(p=>p.data.length),[0,3,0]);
  assert.equal(calls,1);
  at++;
  assert.equal((await router(codes)).providers[2].data.length,3);
  assert.equal(calls,2);
});

test('a late successful worker from an earlier request cannot clear a newer rejection',async()=>{
  let release,calls=0;
  const router=createQuoteRouter({now:()=>new Date(start),fetchProvider:(selection,{onlyProvider})=>{
    if(++calls===1)return new Promise(resolve=>{release=()=>resolve(response(onlyProvider,selection));});
    return response(onlyProvider,[],start,{httpStatus:429,retryAfterSec:900});
  }});
  const earlier=router(codes,{onlyProvider:'sina'});
  await router([codes[1]],{onlyProvider:'sina'});
  release();
  await earlier;
  const held=await router([codes[0]],{onlyProvider:'sina'});
  assert.equal(calls,2);
  assert.equal(held.providers[0].data.length,0);
  assert.equal(Date.parse(held.providers[0].retryAt),start+900000);
});

test('known outages start standby alongside the surviving primary, without waiting for it',async()=>{
  let release;
  const calls=[];
  const router=createQuoteRouter({now:()=>new Date(start),fetchProvider:(selection,{onlyProvider})=>{
    calls.push(onlyProvider);
    if(onlyProvider==='sina')return response(onlyProvider,[],start,{httpStatus:403});
    if(onlyProvider==='tencent')return new Promise(done=>{release=()=>done(response(onlyProvider,selection));});
    return response(onlyProvider,selection);
  }});
  for(const expected of [['sina','tencent','eastmoney'],['tencent','eastmoney']]){
    const pending=router(codes);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(calls,expected);
    release();
    const batch=await pending;
    assert.deepEqual(batch.providers.map(p=>p.data.length),[0,3,3]);
    calls.length=0;
  }
});
