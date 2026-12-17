import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { createTdxCollection } from '../tdx-collection.mjs';

function fixture(run) {
  const root = mkdtempSync(join(tmpdir(), 'tdx-controller-')), platform = join(root, 'platform/quant-factor-platform'), runtime = join(root, 'outputs/live-market-data/tdx-trial');
  mkdirSync(join(platform,'config'), {recursive:true}); mkdirSync(runtime, {recursive:true});
  writeFileSync(join(platform,'config/tdx-trial.json'), JSON.stringify({ endpoints:[{host:'127.0.0.1',port:7709}], socket_timeout_seconds:1,deadline_seconds:3,minute_count:2 }));
  const catalog = {revision:1,library_version:3,tdx_codes:['000001'],unresolved_codes:[],stocks:[{code:'000001',name:'fixture'}],categories:[{id:'tdx'}]};
  const calls=[], timers=[];let clock=new Date('2026-12-01T09:00:00Z');
  const options={projectRoot:root,platformRoot:platform,python:'fixture-python',sourceCatalog:{status:()=>structuredClone(catalog)},now:()=>clock,
    setTimer:callback=>{timers.push(callback);return{unref(){}};},clearTimer(){},spawnProcess:(...args)=>{
      const child=new EventEmitter();child.stderr=new EventEmitter();child.kill=()=>{child.killed=true;};calls.push({args,child});return child;
    }};
  const control=createTdxCollection(options);
  const start=()=>control.start({expected_revision:1,expected_library_version:3});
  const publish=(requestId,state='failed')=>{
    const report={request_id:requestId,state,source_revision:1,pool_version:3,stocks:[{code:'000001'}],coverage:{quotes:0,minutes:0,total:1},quotes:[],minutes:[],attempts:[{checks:[{kind:'quote',raw:['large'],ok:false}]}]};
    writeFileSync(join(runtime,'latest.json'),JSON.stringify(report));return report;
  };
  try{return run({root,runtime,catalog,control,options,calls,timers,start,publish,setClock:value=>{clock=new Date(value);}});}
  finally{rmSync(root,{recursive:true,force:true});}
}

test('manual TDX start snapshots versions and refuses duplicate requests',()=>fixture(({control,start,calls,catalog})=>{
  assert.equal(control.status().state,'not_started');const accepted=start();assert.equal(accepted.accepted,true);
  const args=calls[0].args[1],snapshot=JSON.parse(readFileSync(args[args.indexOf('--snapshot')+1],'utf8'));
  assert.deepEqual(snapshot.stocks,[{code:'000001',name:'fixture'}]);assert.equal(snapshot.source_revision,1);
  catalog.tdx_codes=[];assert.equal(snapshot.stocks.length,1);catalog.tdx_codes=['000001'];
  assert.equal(start().accepted,false);assert.equal(calls.length,1);assert.equal(control.status().automatic_enabled,false);
}));

test('a completed failed data request stays failed even when the worker exits zero',()=>fixture(({control,start,calls,publish})=>{
  const request=start();publish(request.request_id);calls[0].child.emit('close',0);
  const state=control.status();assert.equal(state.state,'failed');assert.equal(state.report.attempts[0].checks[0].raw,undefined);
  assert.equal(state.current_config,true);assert.equal(state.can_start,false);
}));

test('stale versions and removed selections cannot start any requests',()=>fixture(({control,calls,catalog})=>{
  assert.throws(()=>control.start({expected_revision:0,expected_library_version:3}),/版本已变化/);
  catalog.unresolved_codes=['000001'];assert.throws(()=>control.start({expected_revision:1,expected_library_version:3}),/库外/);
  assert.equal(calls.length,0);
}));

test('old successful results cannot be mistaken for a new running or failed request',()=>fixture(({control,start,publish,calls})=>{
  publish('old','sample_available');const request=start();assert.notEqual(request.request_id,'old');assert.equal(control.status().report,null);
  calls[0].child.emit('close',1);assert.equal(control.status().state,'failed');assert.equal(control.status().report,null);
}));

test('watchdog kills only the owned trial and cannot turn timeout into success',()=>fixture(({control,start,publish,calls,timers})=>{
  const request=start();publish(request.request_id,'sample_available');timers[0]();assert.equal(calls[0].child.killed,true);
  calls[0].child.emit('close',0);assert.equal(control.status().state,'failed');assert.match(control.status().error,/45秒/);
}));

test('restart waits for an in-flight deadline then permits a manual retry without killing another process',()=>fixture(({control,start,options,setClock,calls})=>{
  start();const restarted=createTdxCollection(options);assert.equal(restarted.status().active,true);
  assert.equal(restarted.start({expected_revision:1,expected_library_version:3}).accepted,false);
  setClock('2026-12-01T09:01:01Z');assert.equal(restarted.status().state,'interrupted');assert.equal(restarted.status().can_start,true);
  assert.equal(calls[0].child.killed,undefined);
}));

test('old pool results become historical and collector spawn errors are visible',()=>fixture(({control,start,publish,calls,catalog,options,setClock})=>{
  const request=start();publish(request.request_id,'sample_available');calls[0].child.emit('close',0);
  catalog.library_version=4;assert.equal(control.status().state,'configuration_changed');catalog.library_version=3;
  setClock('2026-12-01T09:01:01Z');
  const failed=createTdxCollection({...options,spawnProcess:()=>{throw Error('fixture missing Python');}});
  assert.equal(failed.start({expected_revision:1,expected_library_version:3}).accepted,false);assert.equal(failed.status().state,'failed');
}));

test('official client uses a separate worker, configuration and runtime from old public-server failures',()=>fixture(({root,runtime,options,calls,publish})=>{
  publish('old-public-failure');const old=readFileSync(join(runtime,'latest.json'),'utf8');
  const config=join(root,'platform/quant-factor-platform/config/tdx-local.json');
  writeFileSync(config,JSON.stringify({transport:'tq_local_http',deadline_seconds:30}));
  const local=createTdxCollection({...options,transport:'tq_local_http',configFile:'tdx-local.json'});
  assert.equal(local.status().state,'not_started');const run=local.start({expected_revision:1,expected_library_version:3});assert.equal(run.accepted,true);
  assert.match(calls[0].args[1][0],/tq_local_probe\.py$/);
  assert.match(calls[0].args[1].at(-1),/tdx-local$/);assert.equal(readFileSync(join(runtime,'latest.json'),'utf8'),old);
}));

test('official category exposes partial data and permission limits separately',()=>fixture(({root,options,catalog,calls})=>{
  writeFileSync(join(root,'platform/quant-factor-platform/config/tdx-local.json'),'{}');
  const local=createTdxCollection({...options,transport:'tq_local_http',configFile:'tdx-local.json'});
  const run=local.start({expected_revision:1,expected_library_version:3});
  const path=join(root,'outputs/live-market-data/tdx-local/latest.json');
  writeFileSync(path,JSON.stringify({transport:'tq_local_http',request_id:run.request_id,state:'partial',source_revision:1,pool_version:3,
    stocks:[{code:'000001'}],capabilities:{quote:'available',daily:'available',minute:'permission_denied'},attempts:[]}));
  calls[0].child.emit('close',0);
  const value=local.enrich(catalog);assert.equal(value.tdx_collection.state,'partial');assert.equal(value.tdx_collection.current_config,true);
  assert.equal(value.categories[0].capabilities.minute,'permission_denied');assert.match(value.categories[0].name,/官方客户端/);
  assert.deepEqual(value.categories[0].providers,['tdx.local.quote','tdx.local.daily','tdx.local.minute']);
  catalog.library_version++;
  const obsolete=local.enrich(catalog);
  assert.equal(obsolete.tdx_collection.state,'configuration_changed');
  assert.deepEqual(obsolete.categories[0].capabilities,{});
}));

test('TQ connection diagnosis reaches the catalog without substituting an earlier cached sample',()=>fixture(({root,options,catalog,calls})=>{
  writeFileSync(join(root,'platform/quant-factor-platform/config/tdx-local.json'),'{}');
  const local=createTdxCollection({...options,transport:'tq_local_http',configFile:'tdx-local.json'});
  assert.match(local.status().note,/启动并登录.*127\.0\.0\.1:17709/);
  const run=local.start({expected_revision:1,expected_library_version:3});
  const folder=join(root,'outputs/live-market-data/tdx-local');
  const base={transport:'tq_local_http',source_revision:1,pool_version:3,stocks:[{code:'000001'}]};
  writeFileSync(join(folder,'last-sample.json'),JSON.stringify({...base,run_id:'previous',state:'partial'}));
  const report={...base,run_id:'new',request_id:run.request_id,state:'failed',attempts:[{checks:[{kind:'quote',ok:false,error_type:'ConnectionError'}]}]};
  writeFileSync(join(folder,'latest.json'),JSON.stringify(report));
  calls[0].child.emit('close',0);
  const value=local.enrich(catalog);
  assert.equal(value.tdx_collection.state,'failed');
  assert.equal(value.tdx_collection.cached_sample.run_id,'previous');
  assert.match(value.tdx_collection.error,/无法连接.*启动并登录.*127\.0\.0\.1:17709/);
  assert.equal(value.categories[0].note,value.tdx_collection.error);
  writeFileSync(join(folder,'latest.json'),JSON.stringify({...report,error:'TQ 接口响应超时'}));
  assert.equal(local.status().error,'TQ 接口响应超时');
  catalog.library_version++;
  assert.equal(local.status().error,null);
  assert.equal(local.status().cached_sample,null);
}));

test('older TQ reports missing daily data are partial even when marked available',()=>fixture(({root,options})=>{
  const folder=join(root,'outputs/live-market-data/tdx-local');
  mkdirSync(folder);
  const value={transport:'tq_local_http',source_revision:1,pool_version:3,stocks:[{code:'000001'}],run_id:'same',
    state:'sample_available',capabilities:{quote:'available',daily:'unavailable',minute:'available'}};
  for(const path of ['latest.json','last-sample.json'])writeFileSync(join(folder,path),JSON.stringify(value));
  const local=createTdxCollection({...options,transport:'tq_local_http',configFile:'tdx-local.json'});
  assert.equal(local.status().state,'partial');
  assert.equal(local.status().cached_sample,null);
}));
