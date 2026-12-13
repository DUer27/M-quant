import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,existsSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createStrategyCollection,applyStrategyCollectionPool} from '../strategy-collection.mjs';

const account=(id='first',codes=['000001'])=>({available:true,id,revision:1,accountName:'测试策略',source:'external',executionPolicy:'snapshot-delta-paper.v1',accountSetup:{strategyId:'kline',targets:codes.map(symbol=>({symbol,weight:0.1}))},quotes:codes.map(code=>({code})),tradingEnabled:false});
function fixture(fn){const root=mkdtempSync(join(tmpdir(),'strategy-collection-'));let current=account();const desk={status:()=>structuredClone(current)},controller=createStrategyCollection({projectRoot:root,desk}),file=join(root,'outputs/live-market-data/strategy-collection/settings.json');try{return fn({root,desk,controller,file,set:value=>{current=value;}});}finally{rmSync(root,{recursive:true,force:true});}}
const enable=controller=>{const s=controller.status();return controller.settings({enabled:true,expected_account_id:s.accountId,expected_strategy_pool:s.poolRevision});};

test('reading strategy demand is read-only and enabling it never unlocks trading or overwrites the manual pool',()=>fixture(({controller,file,desk})=>{
  const original=desk.status(),manual={codes:['600519'],minute_codes:['600519'],minute_audit_codes:[],pool_version:3,automatic_enabled:true};
  assert.equal(controller.status().enabled,false);assert.equal(existsSync(file),false);assert.equal(applyStrategyCollectionPool(manual,controller.status()),manual);
  const binding=enable(controller),effective=applyStrategyCollectionPool(manual,binding);
  assert.deepEqual(effective.codes,['000001']);assert.deepEqual(effective.minute_codes,['000001']);assert.equal(effective.automatic_enabled,true);
  assert.deepEqual(manual.codes,['600519']);assert.deepEqual(desk.status(),original);assert.equal(binding.brokerExecutionAllowed,false);
  assert.equal(JSON.parse(readFileSync(file)).enabled,true);
}));

test('account and target changes replace demand, while quote revisions cannot churn the pool identity',()=>fixture(({controller,set,root,desk})=>{
  const a=enable(controller),same=account();same.revision=99;same.quotes[0].last=11;set(same);assert.equal(controller.status().poolRevision,a.poolRevision);
  set(account('second',['600519','000002']));const b=controller.status();assert.equal(b.enabled,true);assert.deepEqual(b.codes,['000002','600519']);assert.notEqual(b.poolRevision,a.poolRevision);
  assert.throws(()=>controller.settings({enabled:true,expected_account_id:a.accountId,expected_strategy_pool:a.poolRevision}),/已变化/);
  const restored=createStrategyCollection({projectRoot:root,desk});assert.equal(restored.status().enabled,true);assert.deepEqual(restored.status().codes,b.codes);
  controller.settings({enabled:false});const manual={codes:['000001']};assert.equal(applyStrategyCollectionPool(manual,controller.status()),manual);
}));

test('virtual, missing, oversized and inconsistent strategy pools cannot trigger fallback collection',()=>fixture(({controller,set})=>{
  enable(controller);
  for(const invalid of [{available:false},{...account(),source:'virtual'},account('big',Array.from({length:51},(_,i)=>String(i+1).padStart(6,'0'))),account('board',['688001']),{...account(),accountSetup:{strategyId:'x',targets:[]}}]){
    set(invalid);const s=controller.status();assert.equal(s.ready,false);assert.deepEqual(s.codes,[]);
    const cfg=applyStrategyCollectionPool({codes:['600519'],automatic_enabled:true},s);assert.deepEqual(cfg.codes,[]);assert.equal(cfg.automatic_enabled,false);
  }
}));

test('corrupted collection settings are preserved and cannot enable acquisition',()=>fixture(({root,desk,file})=>{
  mkdirSync(join(file,'..'),{recursive:true});writeFileSync(file,'broken');const controller=createStrategyCollection({projectRoot:root,desk});
  assert.equal(controller.status().ready,false);assert.equal(controller.status().enabled,false);assert.throws(()=>controller.settings({enabled:false}),/不可读/);assert.equal(readFileSync(file,'utf8'),'broken');
}));
