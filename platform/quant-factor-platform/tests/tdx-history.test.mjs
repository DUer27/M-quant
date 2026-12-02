import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {EventEmitter} from 'node:events';
import {createTdxHistory} from '../tdx-history.mjs';
function fixture(run) {
  const root=mkdtempSync(join(tmpdir(),'mquant-tdx-history-')),runtime=join(root,'outputs/live-market-data/tdx-history');
  mkdirSync(join(root,'platform/quant-factor-platform/config'),{recursive:true});
  const lib={version:3,stocks:Array.from({length:50},(_,i)=>({code:'000'+String(i+1).padStart(3,'0'),name:'stock',daily:true}))};
  const save=()=>writeFileSync(join(root,'platform/quant-factor-platform/config/stock-library.json'),JSON.stringify(lib));save();
  const calls=[],timers=[];let clock=new Date('2026-12-01T10:00:00Z'),blocked=false;
  const service=createTdxHistory({projectRoot:root,python:'fixture',now:()=>clock,busy:()=>blocked,setTimer:fn=>{timers.push(fn);return{unref(){}};},clearTimer(){},spawnProcess:(...args)=>{const child=new EventEmitter();child.stderr=new EventEmitter();child.kill=()=>child.killed=true;calls.push({args,child});return child;}});
  const publish=(id,state='synced')=>{writeFileSync(join(runtime,'latest.json'),JSON.stringify({schema:'tdx-history.v1',request_id:id,pool_version:3,stocks:lib.stocks.map(({code,name})=>({code,name})),state,results:[],attempts:[{method:'get_market_data',raw:{large:'secret'}}]}));};
  try{return run({service,lib,save,calls,timers,publish,runtime,setClock:v=>clock=new Date(v),block:()=>blocked=true});}finally{rmSync(root,{recursive:true,force:true});}
}
test('history snapshots all current daily stocks in small batches without modifying library',()=>fixture(({service,calls,runtime,lib})=>{
  const before=JSON.stringify(lib),r=service.start({expected_library_version:3});assert.equal(r.accepted,true);assert.equal(service.status().active,true);
  const args=calls[0].args[1],s=JSON.parse(readFileSync(args[args.indexOf('--snapshot')+1],'utf8'));assert.equal(s.stocks.length,50);assert.equal(s.batch_size,5);assert.equal(s.count,250);assert.equal(s.deadline_seconds,300);assert.equal(JSON.stringify(lib),before);assert.equal(service.start({expected_library_version:3}).accepted,false);assert.equal(calls.length,1);
}));
test('version, conflict and capacity checks prevent unsaved or overlapping jobs',()=>fixture(({service,calls,block})=>{
  assert.throws(()=>service.start({expected_library_version:2}),/版本/);block();assert.equal(service.start({expected_library_version:3}).accepted,false);assert.equal(calls.length,0);
}));
test('failure report cannot be promoted to success by a zero exit code',()=>fixture(({service,publish,calls})=>{
  const r=service.start({expected_library_version:3});publish(r.request_id,'failed');calls[0].child.emit('close',0);assert.equal(service.status().state,'failed');
}));
test('completed results hide raw payloads and changed pool becomes historical',()=>fixture(({service,publish,calls,lib,save})=>{
  const r=service.start({expected_library_version:3});publish(r.request_id);calls[0].child.emit('close',0);assert.equal(service.status().state,'synced');assert.equal(service.status().report.attempts[0].raw,undefined);
  lib.version++;save();assert.equal(service.status().state,'configuration_changed');assert.equal(service.status().current_config,false);
}));
test('watchdog only kills owned process and incomplete jobs never expose an old successful report',()=>fixture(({service,publish,calls,timers,setClock})=>{
  const r=service.start({expected_library_version:3});publish('old');assert.equal(service.status().report,null);timers[0]();assert.equal(calls[0].child.killed,true);calls[0].child.emit('close',1);assert.equal(service.status().state,'failed');assert.match(service.status().error,/330秒/);setClock('2026-12-01T10:01:01Z');assert.equal(service.status().can_start,true);
}));
test('a restart waits for old in-flight deadline and marks interrupted after it',()=>fixture(({service,runtime})=>{
  service.start({expected_library_version:3});
  let clock=new Date('2026-12-01T10:01:00Z');
  const restarted=createTdxHistory({projectRoot:join(runtime,'../../..'),python:'fixture',now:()=>clock});
  assert.equal(restarted.status().active,true);assert.equal(restarted.status().can_start,false);
  clock=new Date('2026-12-01T10:05:31Z');assert.equal(restarted.status().state,'interrupted');assert.equal(restarted.status().can_start,true);
}));
