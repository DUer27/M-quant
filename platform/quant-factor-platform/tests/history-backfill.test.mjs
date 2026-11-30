import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHistoryBackfill} from '../history-backfill.mjs';
import {renderBackfillSummary,renderBackfillReport} from '../assets/history-data.js';

function fixture(t,options={}){
  const root=mkdtempSync(join(tmpdir(),'mquant-backfill-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const runtime=join(root,'runtime'),directory=join(runtime,'history-backfill');mkdirSync(directory,{recursive:true});mkdirSync(join(root,'tools'));writeFileSync(join(root,'tools/history_backfill.py'),'# fixture');
  const live=new Set(),calls=[];
  const service=createHistoryBackfill({projectRoot:root,runtimeDir:runtime,python:'fixture-python',now:()=>new Date('2026-11-28T12:00:00Z'),isAlive:pid=>live.has(pid),launch:(...args)=>{calls.push(args);live.add(456);return {pid:456};},...options});
  const save=(name,value)=>writeFileSync(join(directory,name+'.json'),JSON.stringify(value));
  return {root,runtime,directory,live,calls,service,save};
}
test('read status does not start downloads or fabricate history',t=>{
  const {service,calls,directory}=fixture(t),s=service.status();assert.equal(s.state,'not_started');assert.equal(s.rows,0);assert.equal(s.requested_start,'2009-01-01');assert.equal(s.backtest_eligible,false);assert.equal(calls.length,0);assert.equal(existsSync(join(directory,'control.json')),false);
});
test('adopts an existing independent worker and rejects duplicate resume',t=>{
  const {service,save,live,calls}=fixture(t);live.add(123);save('worker-lock',{pid:123,run_id:'r'});save('status',{state:'running',run_id:'r',total:100,processed:20,rows:42});assert.equal(service.status().running,true);assert.equal(service.status().percent,20);assert.throws(()=>service.resume(),e=>e.status===409);assert.equal(calls.length,0);
});
test('pause requests cooperate with the worker instead of deleting files',t=>{
  const {service,save,live,directory}=fixture(t);live.add(123);save('worker-lock',{pid:123});save('status',{state:'running',rows:90});service.pause();assert.equal(JSON.parse(readFileSync(join(directory,'control.json'))).pause,true);assert.equal(service.status().state,'pausing');assert.equal(service.status().rows,90);
});
test('stale running status is interrupted and can start using configured interpreter',t=>{
  const {service,save,calls,directory,root}=fixture(t);save('worker-lock',{pid:123,run_id:'old'});save('status',{state:'running',run_id:'old'});assert.equal(service.status().state,'interrupted');assert.equal(service.resume().accepted,true);assert.equal(calls[0][0],'fixture-python');assert.deepEqual(calls[0][1],[join(root,'tools/history_backfill.py'),'--root',root,'--workers','3','--interval','0.18','--review-edges']);assert.equal(JSON.parse(readFileSync(join(directory,'control.json'))).pause,false);assert.equal(service.status().running,true);assert.throws(()=>service.resume(),e=>e.status===409);
});
test('async launch failure is displayed and permits retry',t=>{
  let onError;const {service}=fixture(t,{launch:(_python,_args,_options,callback)=>{onError=callback;return {pid:456};}});service.resume();onError(Error('ENOENT'));assert.equal(service.status().state,'failed');assert.match(service.status().message,/ENOENT/);assert.equal(service.resume().accepted,true);
});
test('sync catalog runs once only after a real terminal download state',t=>{
  const {service,save}=fixture(t);let starts=0;
  const catalog={status:()=>({job:{state:'completed'},config:{version:4},audit:null}),start:body=>{starts++;assert.deepEqual(body,{scope:'local',expected_version:4});}};
  save('status',{state:'running',run_id:'r',finished_at:'2026-11-28T20:00:00+08:00'});assert.equal(service.syncCatalog(catalog),false);
  save('status',{state:'partial',run_id:'r',finished_at:'2026-11-28T20:00:00+08:00'});assert.equal(service.syncCatalog(catalog),true);assert.equal(service.syncCatalog(catalog),false);assert.equal(starts,1);
});
test('a busy catalog worker is not duplicated and a newer full catalog needs no rebuild',t=>{
  const {service,save}=fixture(t);save('status',{state:'finished',run_id:'r',finished_at:'2026-11-28T12:00:00Z'});const catalog={status:()=>({job:{state:'running'}}),start:()=>assert.fail('duplicate scan')};assert.equal(service.syncCatalog(catalog),false);catalog.status=()=>({job:{state:'completed'},audit:{scope:'local',started_at:'2026-11-28T20:00:01+08:00',completed_at:'2026-11-28T12:01:00Z'}});assert.equal(service.syncCatalog(catalog),true);
});
test('an inventory begun before download finished cannot hide files discovered afterwards',t=>{
  const {service,save}=fixture(t);save('status',{state:'partial',run_id:'r',finished_at:'2026-11-28T20:00:00+08:00'});let starts=0;const catalog={status:()=>({job:{state:'completed'},config:{version:1},audit:{scope:'local',started_at:'2026-11-28T11:59:00Z',completed_at:'2026-11-28T12:01:00Z'}}),start:()=>starts++};assert.equal(service.syncCatalog(catalog),true);assert.equal(starts,1);
});
test('verification reports are run-scoped and cannot reuse a previous download result',t=>{
  const {service,save}=fixture(t);save('status',{state:'partial',run_id:'new'});save('coverage-summary',{run_id:'old',rows:1});save('coverage-report',{run_id:'old',failed:[]});assert.equal(service.status().verification,null);assert.throws(()=>service.report(),e=>e.status===409);save('coverage-summary',{run_id:'new',verified_files:1});save('coverage-report',{run_id:'new',failed:[],boundary_issues:[{code:'000001'}]});assert.equal(service.report().boundary_total,1);assert.equal(service.report().summary.verified_files,1);
});
test('backfill progress escapes external names and reports actual start-year rows',()=>{
  const html=renderBackfillSummary({processed:1,total:5,downloaded:1,rows:20,years:{2009:3},active:[{code:'000001',name:'<img src=x>'}],actual_end:'2026-11-27'});assert.ok(!html.includes('<img'));assert.match(html,/2009年已取得 3 条/);assert.match(html,/2026-11-27/);
});
test('completed report separates nontrading evidence, non-equity exclusions and quarantined records',()=>{
  const html=renderBackfillReport({summary:{verified_files:2,quarantined_rows:1},failed:[],nontrading:[{code:'000787',name:'<img>',status_records:999}],excluded:[{code:'810011',name:'优机定转'}],quarantine:[{code:'688089',name:'样本',rows:1}],integrity_issues:[],boundary_total:1,boundary_issues:[{code:'000017',first_date:'2010-03-18'}]});assert.ok(!html.includes('<img>'));assert.match(html,/平移报价未计入成交行情/);assert.match(html,/可转债/);assert.match(html,/隔离 1 条/);
});
