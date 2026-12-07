import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {EventEmitter} from 'node:events';
import {createAllMarketData} from '../all-market-data.mjs';

function fixture(time='2026-11-30T19:00:00+08:00'){
  const root=mkdtempSync(join(tmpdir(),'mquant-all-market-')),platform=join(root,'platform'),runtime=join(root,'outputs/live-market-data/all-market-daily');
  mkdirSync(join(platform,'config'),{recursive:true});mkdirSync(runtime,{recursive:true});
  writeFileSync(join(platform,'config/all-market-data.json'),JSON.stringify({enabled:true,schedule_time:'18:30',completed_bar_after:'16:30',retry_interval_minutes:30,max_auto_attempts_per_day:3}));
  writeFileSync(join(runtime,'calendar.json'),JSON.stringify({dates:['2026-11-27','2026-11-30','2026-12-01']}));
  let spawns=0,clock=new Date(time);const children=[],calls=[];
  const controller=createAllMarketData({projectRoot:root,platformRoot:platform,python:'fixture-python',now:()=>clock,isAlive:()=>false,spawnProcess:(...args)=>{spawns++;calls.push(args);const child=new EventEmitter();children.push(child);return child;}});
  return {controller,runtime,spawns:()=>spawns,children,calls,config:extra=>{const path=join(platform,'config/all-market-data.json');writeFileSync(path,JSON.stringify({...JSON.parse(readFileSync(path)),...extra}));},advance:ms=>{clock=new Date(clock.getTime()+ms);},state:value=>writeFileSync(join(runtime,'status.json'),JSON.stringify(value))};
}
test('automatic update runs once and does not overlap',()=>{const f=fixture();f.controller.tick();f.controller.tick();assert.equal(f.spawns(),1);});
test('no full market requests during trading hours',()=>{const f=fixture('2026-11-30T10:00:00+08:00');f.controller.tick();assert.equal(f.spawns(),0);});
test('current trading day waits until configured evening schedule',()=>{const f=fixture('2026-11-30T17:00:00+08:00');f.controller.tick();assert.equal(f.spawns(),0);});
test('startup on weekend catches up to last completed trading day',()=>{const f=fixture('2026-11-29T17:00:00+08:00');f.controller.tick();assert.equal(f.spawns(),1);});
test('complete checked current data is not re-downloaded',()=>{const f=fixture();f.state({state:'ready',checked_date:'2026-11-30',universe_complete:true});f.controller.tick();assert.equal(f.spawns(),0);});
test('failed attempts back off and stop at three per target day',()=>{const f=fixture();for(let i=0;i<3;i++){f.controller.tick();f.children[i].emit('close',1);f.controller.tick();assert.equal(f.spawns(),i+1);f.advance(31*60000);}f.controller.tick();assert.equal(f.spawns(),3);});
test('pause persists disabled config and requests cooperative stop',()=>{const f=fixture();f.controller.pause();f.controller.tick();assert.equal(f.spawns(),0);assert.equal(JSON.parse(readFileSync(join(f.runtime,'control.json'))).pause,true);});
test('stale complete result becomes stale in status',()=>{const f=fixture();f.state({state:'ready',checked_date:'2026-11-27',universe_complete:true});assert.equal(f.controller.status().state,'stale');});
test('completed refresh updates inventory once and busy inventories wait',()=>{const f=fixture();let starts=0,busy=true;f.state({state:'partial',run_id:'real-run',finished_at:'2026-11-30T10:45:00Z'});const catalog={status:()=>({job:{state:busy?'running':'completed'},config:{version:1},audit:null}),start:args=>{starts++;assert.equal(args.scope,'local');}};assert.equal(f.controller.syncCatalog(catalog),false);busy=false;assert.equal(f.controller.syncCatalog(catalog),true);assert.equal(f.controller.syncCatalog(catalog),false);assert.equal(starts,1);});

test('incremental scheduler dispatches daily worker and leaves shared attempt accounting to its lock',()=>{
  const f=fixture();f.config({mode:'unified-incremental',stage_sizes:[50,100,0]});f.controller.tick();
  assert.match(f.calls[0][1][0],/unified_daily_update\.py$/);assert.ok(f.calls[0][1].includes('--automatic'));
  assert.equal(f.controller.status().stage_size,50);assert.deepEqual(f.controller.status().scheduler,{});
});
test('a completed incremental stage does not require whole-universe completion to stop retrying',()=>{
  const f=fixture();f.config({mode:'unified-incremental'});f.state({state:'ready',checked_date:'2026-11-30',scope_complete:true,universe_complete:false});
  f.controller.tick();assert.equal(f.spawns(),0);assert.equal(f.controller.status().state,'ready');
});
test('failure before Python scheduling reports failure and still backs off',()=>{
  const f=fixture();f.config({mode:'unified-incremental'});f.controller.tick();f.children[0].emit('close',1);f.controller.tick();
  assert.equal(f.spawns(),1);assert.equal(f.controller.status().state,'failed');assert.equal(f.controller.status().scheduler.attempts,1);
});


test('manual daily expansion dispatches only the next verified stage and cannot overlap',()=>{
  const f=fixture();f.config({mode:'unified-incremental',stage_sizes:[50,100,500,0]});
  assert.equal(f.controller.status().can_expand,false);assert.throws(()=>f.controller.start('expand'),/核验/);assert.equal(f.spawns(),0);
  f.state({state:'ready',checked_date:'2026-11-30',scope_complete:true,stage_index:0,stage_size:50,universe_total:5582,universe_review:{complete:true}});
  assert.equal(f.controller.status().can_expand,true);assert.equal(f.controller.status().expansion_size,100);
  assert.equal(f.controller.start('expand').accepted,true);assert.ok(f.calls[0][1].includes('--expand-stage'));assert.ok(!f.calls[0][1].includes('--automatic'));
  assert.equal(f.controller.status().can_expand,false);assert.equal(f.controller.start('expand').accepted,false);assert.equal(f.spawns(),1);
});

test('partial, outdated, unverified or full-universe results never authorize manual expansion',()=>{
  const f=fixture();f.config({mode:'unified-incremental',stage_sizes:[50,100,0]});
  const base={state:'ready',checked_date:'2026-11-30',scope_complete:true,stage_index:0,stage_size:50,universe_total:5582,universe_review:{complete:true}};
  for(const extra of [{state:'partial'},{checked_date:'2026-11-27'},{universe_review:{}},{stage_size:5582},{stage_index:2}]){f.state({...base,...extra});assert.equal(f.controller.status().can_expand,false);}
});

test('global expansion summary counts the configured pool separately from persisted simulation records',()=>{
  const f=fixture();f.config({mode:'unified-incremental',stage_sizes:[50,100,500,1000,0]});
  mkdirSync(join(f.runtime,'../paper-market'),{recursive:true});
  writeFileSync(join(f.runtime,'../paper-market/daily-records.json'),JSON.stringify({schema:'mquant.paper-daily-records.v1',target:'2026-11-30',codes:Object.fromEntries(Array.from({length:500},(_,i)=>[String(i+1).padStart(6,'0'),{}]))}));
  f.state({state:'ready',stage_size:500,coverage:{fresh:500,total:500},checked_date:'2026-11-30'});
  let s=f.controller.status().expansion;assert.equal(s.initial_size,50);assert.equal(s.pool_size,500);assert.equal(s.added_size,450);assert.equal(s.published_size,500);
  f.state({state:'running',stage_size:1000,coverage:{fresh:600,total:1000}});s=f.controller.status().expansion;
  assert.equal(s.pool_size,1000);assert.equal(s.added_size,950);assert.equal(s.published_size,500);assert.equal(s.published_target,'2026-11-30');
});
