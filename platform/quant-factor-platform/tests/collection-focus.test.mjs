import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {collectionFocus,assertIntradayAutomationOpen} from '../collection-focus.mjs';
import {effectiveConfig} from '../stock-library.mjs';
import {createMarketCenter} from '../market-center.mjs';
import {createIntradayTrial} from '../intraday-trial.mjs';

function fixture(run){
  const root=mkdtempSync(join(tmpdir(),'daily-focus-')),path=join(root,'platform/quant-factor-platform/config/intraday-trial.json');mkdirSync(join(path,'..'),{recursive:true});
  writeFileSync(path,JSON.stringify({automation_sealed:true,sealed_reason:'日K优先',automatic_enabled:true}));
  try{return run({root,path});}finally{rmSync(root,{recursive:true,force:true});}
}
test('sealed focus rejects automatic intraday activation and can be explicitly reopened',()=>fixture(({root,path})=>{
  assert.equal(collectionFocus(root).mode,'daily');assert.throws(()=>assertIntradayAutomationOpen(root),/日K优先/);
  writeFileSync(path,JSON.stringify({automation_sealed:false}));assert.doesNotThrow(()=>assertIntradayAutomationOpen(root));
}));
test('effective worker snapshots force automation and backfill off while retaining selections',()=>{
  const base={automation_sealed:true,automatic_enabled:true,backfill:{enabled:true}},library={version:1,stocks:[{code:'000001',name:'fixture',daily:true,quote:true,minute:true,audit:true,priority:0}]};
  const cfg=effectiveConfig(base,library,'intraday');assert.equal(cfg.automatic_enabled,false);assert.equal(cfg.backfill.enabled,false);assert.deepEqual(cfg.codes,['000001']);assert.deepEqual(cfg.minute_audit_codes,['000001']);
});
test('shared quote automation is sealed while cached data remains readable',()=>fixture(({root})=>{
  const hub=createMarketCenter({projectRoot:root,library:()=>({stocks:[]}),timers:false});
  try{assert.throws(()=>hub.start({codes:['000001']}),/日K优先/);assert.equal(hub.status().focus.intraday_sealed,true);assert.ok(hub.cachedBatch());}finally{hub.dispose();}
}));
test('sealed automation and recovery controls respond without a server exception or spawning work',()=>fixture(({root})=>{
  let starts=0;const controller=createIntradayTrial({projectRoot:root,platformRoot:join(root,'platform/quant-factor-platform'),python:'fixture',spawnProcess:()=>{starts++;throw Error('must not start');}});
  assert.equal(controller.setAutomatic(true).accepted,false);assert.equal(controller.setBackfillEnabled(true).enabled,false);
  controller.tick();assert.equal(starts,0);assert.equal(controller.status({light:true}).automation_sealed,true);
}));
