import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {createHistoryCatalog,validateHistoryRange} from '../history-catalog.mjs';
import {parseHistoryCsvLine,historyDate,inspectHistoryFile,discoverHistoryFiles} from '../history-catalog-worker.mjs';
import {renderHistoryRows,mountHistoryData} from '../assets/history-data.js';

const header='date,code,open,high,low,close,volume,amount,source,adjust,name\n';
const line=(date='2026-11-25',code='000001',extra={})=>{const row={date,code,open:10,high:12,low:9,close:11,volume:100,amount:1100,source:'fixture.daily',adjust:'none',name:'验证用记录',...extra};return Object.values(row).join(',')+'\n';};
function fixture(t,options={}){
  const root=mkdtempSync(join(tmpdir(),'mquant-history-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const platformRoot=join(root,'platform/quant-factor-platform'),cache=join(root,'cache'),minute=join(root,'minute'),runtime=join(root,'runtime');
  mkdirSync(join(platformRoot,'config'),{recursive:true});mkdirSync(cache);mkdirSync(minute);
  writeFileSync(join(platformRoot,'config/stock-library.json'),JSON.stringify({version:2,stocks:[{code:'000001',name:'样本一',daily:true},{code:'600519',name:'样本二',daily:false}]}));
  const roots=[{key:'daily',label:'样本日线',path:cache,format:'csv'},{key:'minute',label:'样本分钟',path:minute,format:'json'}];
  const service=createHistoryCatalog({projectRoot:root,platformRoot,runtimeDir:runtime,roots,now:()=>new Date('2026-11-28T11:00:00Z'),...options});
  t.after(()=>service.cancel());return {root,cache,minute,runtime,platformRoot,roots,service};
}
async function completed(service){for(let i=0;i<300;i++){const state=service.status();if(state.job.state!=='running')return state;await new Promise(resolve=>setTimeout(resolve,10));}throw Error('检查未在预期时间完成');}

test('new manager exposes eighteen unknown years without scanning, downloading or fabricating data',t=>{
  const {service,runtime}=fixture(t);const value=service.status();assert.equal(value.years.length,18);assert.equal(value.config.start,'2009-01-01');assert.equal(value.config.end,'2026-12-31');assert.equal(value.summary.rows,0);assert.equal(value.audit,null);assert.ok(value.years.every(y=>y.state==='not_checked'&&!y.complete));assert.equal(value.effective_end,'2026-11-28');assert.equal(existsSync(runtime),false);
});
test('management years validate real dates, bounds, order and full-year identity',()=>{
  assert.deepEqual(validateHistoryRange('2009-01-01','2026-12-31'),{start:'2009-01-01',end:'2026-12-31'});
  for(const pair of [['2008-01-01','2026-12-31'],['2009-01-01','2027-12-31'],['2026-01-01','2025-12-31'],['2025-02-30','2026-12-31'],['2025-02-01','2026-12-31'],[null,'2026-12-31']])assert.throws(()=>validateHistoryRange(...pair));
});
test('saving range is versioned and persistent without changing the collection stock pool',t=>{
  const {service,platformRoot,runtime}=fixture(t),path=join(platformRoot,'config/stock-library.json'),before=readFileSync(path,'utf8');
  const result=service.configure({start:'2015-01-01',end:'2026-12-31',expected_version:1});assert.equal(result.config.version,2);assert.equal(readFileSync(path,'utf8'),before);assert.equal(JSON.parse(readFileSync(join(runtime,'history-catalog/config.json'))).start,'2015-01-01');assert.throws(()=>service.configure({start:'2009-01-01',end:'2026-12-31',expected_version:1}),e=>e.status===409);
});
test('CSV parser preserves quoted commas, quotes and empty values while invalid dates stay invalid',()=>{
  assert.deepEqual(parseHistoryCsvLine('a,"b,c","d""e",'),['a','b,c','d"e','']);assert.throws(()=>parseHistoryCsvLine('a,"b'));
  assert.equal(historyDate('2026-02-30','1d'),null);assert.equal(historyDate('2026-11-25','1d'),'2026-11-25');assert.equal(historyDate('2026-11-24T16:30:00Z','1m'),'2026-11-25');assert.equal(historyDate('09:31','1m'),null);
});
test('managed audit reads real records per year, excludes future dates and preserves source files',async t=>{
  const {service,cache}=fixture(t);const path=join(cache,'000001.csv'),csv=header+line('2009-01-05')+line('2025-01-02')+line('2026-11-25')+line('2026-12-01');writeFileSync(path,csv);writeFileSync(join(cache,'600519.csv'),header+line('2025-01-02','600519'));
  service.start({scope:'managed',expected_version:1});const result=await completed(service);assert.equal(result.job.state,'completed');assert.equal(result.audit.files,1);assert.equal(result.summary.rows,3);assert.equal(result.summary.stocks,1);assert.equal(result.years.find(y=>y.year===2009).rows,1);assert.equal(result.years.find(y=>y.year===2010).complete,false);assert.equal(result.datasets[0].last_date,'2026-11-25');assert.match(result.datasets[0].issues.join(''),/晚于检查上限/);assert.equal(readFileSync(path,'utf8'),csv);assert.equal(result.datasets[0].backtest_eligible,false);
});
test('all-local scope, source/adjustment separation, filters and preview retain genuine values',async t=>{
  const {service,cache}=fixture(t);writeFileSync(join(cache,'000001.csv'),header+line('2024-01-02')+line('2025-01-02','000001',{source:'another.source',adjust:'qfq'}));writeFileSync(join(cache,'600519.csv'),header+line('2025-01-02','600519'));
  service.start({scope:'local',expected_version:1});const all=await completed(service);assert.equal(all.total,3);assert.equal(all.summary.stocks,2);
  const result=service.status(new URLSearchParams({year:'2025',frequency:'1d',adjust:'qfq',q:'000001'}));assert.equal(result.total,1);assert.equal(result.datasets[0].source,'another.source');assert.equal(result.datasets[0].filtered_rows,1);const preview=await service.preview(new URLSearchParams({id:result.datasets[0].id,year:'2025'}));assert.equal(preview.rows[0].close,11);assert.equal(preview.rows[0].adjust,'qfq');assert.equal(preview.backtest_eligible,false);assert.equal(preview.rows.length,1);
});
test('range changes recompute annual totals without treating out-of-target rows as coverage',async t=>{
  const {service,cache}=fixture(t);writeFileSync(join(cache,'000001.csv'),header+line('2009-01-05')+line('2025-01-02'));service.start({scope:'managed',expected_version:1});await completed(service);
  service.configure({start:'2025-01-01',end:'2026-12-31',expected_version:1});const result=service.status();assert.equal(result.summary.rows,1);assert.equal(result.years[0].state,'outside_target');assert.equal(service.status(new URLSearchParams({year:'2009'})).total,0);
});
test('duplicates, invalid OHLC and changed files cannot silently become usable backtest inputs',async t=>{
  const {service,cache}=fixture(t),path=join(cache,'000001.csv');writeFileSync(path,header+line()+line()+line('2026-11-26','000001',{high:3})+line('2026-11-27','000001',{volume:''}));service.start({scope:'managed',expected_version:1});const result=await completed(service),dataset=result.datasets[0];assert.equal(dataset.rows,1);assert.match(dataset.issues.join(''),/重复/);assert.match(dataset.issues.join(''),/OHLCV异常/);writeFileSync(path,header+line('2026-11-24'));await assert.rejects(()=>service.preview(new URLSearchParams({id:dataset.id})),e=>e.status===409);
});
test('minute caches remain candidates even when incoming payload falsely claims verified closure',async t=>{
  const {service,minute}=fixture(t);writeFileSync(join(minute,'000001.json'),JSON.stringify({data:{code:'000001',source:'fixture.minute',adjust:'none',rows:[{time:'2026-11-25T09:31:00+08:00',open:10,high:12,low:9,close:11,volume:100,closure_verified:true}]}}));writeFileSync(join(minute,'000001.meta.json'),'{}');service.start({scope:'managed',expected_version:1});const result=await completed(service);assert.equal(result.audit.files,1);assert.equal(result.datasets[0].frequency,'1m');assert.equal(result.datasets[0].backtest_eligible,false);assert.match(result.datasets[0].issues.join(''),/尚未核验闭合/);
});
test('file failures are reported and one bad CSV does not remove unrelated real inventory',async t=>{
  const {service,cache}=fixture(t);writeFileSync(join(cache,'000001.csv'),header+line());writeFileSync(join(cache,'600519.csv'),'date,close\n2026-11-25,10\n');writeFileSync(join(cache,'000063.csv'),header+line('2026-11-25','000063',{high:3}));service.start({scope:'local',expected_version:1});const result=await completed(service);assert.equal(result.summary.stocks,1);assert.equal(result.audit.errors.length,2);assert.ok(result.audit.errors.some(error=>/缺少/.test(error.reason)));assert.ok(result.audit.errors.some(error=>/OHLCV/.test(error.reason)));
});
test('known calendar caps the audit at the latest ended session rather than an unclosed day',async t=>{
  const {service,cache,runtime}=fixture(t,{now:()=>new Date('2026-11-27T06:00:00Z')});mkdirSync(runtime,{recursive:true});writeFileSync(join(runtime,'calendar.json'),JSON.stringify({dates:['2026-11-26','2026-11-27','2026-11-30']}));writeFileSync(join(cache,'000001.csv'),header+line('2026-11-26')+line('2026-11-27'));service.start({scope:'managed',expected_version:1});const result=await completed(service);assert.equal(result.effective_end,'2026-11-26');assert.equal(result.summary.rows,1);
});
test('duplicate jobs and invalid operations are rejected; cancelling retains the last completed inventory',async t=>{
  let stub;const {service}=fixture(t,{workerFactory:()=>{stub=new EventEmitter();stub.terminate=async()=>0;return stub;}});service.start({scope:'managed',expected_version:1});assert.throws(()=>service.start({scope:'managed',expected_version:1}),e=>e.status===409);assert.throws(()=>service.configure({start:'2010-01-01',end:'2026-12-31',expected_version:1}),e=>e.status===409);await service.cancel();assert.equal(service.status().job.state,'cancelled');stub.emit('message',{type:'result',value:{datasets:[],errors:[],processed:0,total:0}});assert.equal(service.status().audit,null);assert.throws(()=>service.start({scope:'invalid',expected_version:1}));
});
test('restarted audit is marked interrupted and completed inventory remains queryable',async t=>{
  const {service,cache,root,platformRoot,runtime,roots}=fixture(t);writeFileSync(join(cache,'000001.csv'),header+line());service.start({scope:'managed',expected_version:1});await completed(service);writeFileSync(join(runtime,'history-catalog/job.json'),JSON.stringify({state:'running',processed:1,total:2}));const reloaded=createHistoryCatalog({projectRoot:root,platformRoot,runtimeDir:runtime,roots});assert.equal(reloaded.status().job.state,'interrupted');assert.equal(reloaded.status().summary.rows,1);assert.equal(reloaded.exportData(new URLSearchParams()).backtest_eligible,false);
});
test('path traversal and malformed filters cannot select arbitrary data files',async t=>{
  const {service}=fixture(t);for(const params of [{year:'2008'},{frequency:'tick'},{adjust:'x'},{page:'-1'},{q:'x'.repeat(61)}])assert.throws(()=>service.status(new URLSearchParams(params)));await assert.rejects(()=>service.preview(new URLSearchParams({id:'../../config'})),e=>e.status===404);
});
test('dataset pagination and exported filters cover only matching records',async t=>{
  const {service,cache}=fixture(t);for(let i=0;i<28;i++){const code=String(i+1).padStart(6,'0');writeFileSync(join(cache,code+'.csv'),header+line('2025-01-02',code));}service.start({scope:'local',expected_version:1});const result=await completed(service);assert.equal(result.datasets.length,25);assert.equal(result.pages,2);assert.equal(service.status(new URLSearchParams({page:'2'})).datasets.length,3);const exported=service.exportData(new URLSearchParams({q:'000001'}));assert.equal(exported.datasets.length,1);assert.equal(exported.datasets[0].file,undefined);
});
test('inventory markup escapes external stock values and never labels candidates as ready',()=>{
  const html=renderHistoryRows([{id:'x',code:'000001',name:'<img src=x onerror=bad()>',frequency:'1m',source:'<script>',issues:[],rows:1}]);assert.ok(!html.includes('<img'));assert.ok(!html.includes('<script>'));assert.match(html,/未放行回测/);assert.match(html,/分钟候选/);assert.match(renderHistoryRows([]),/没有已建档数据/);
});
test('hidden history panel does not query or initiate any data collection',()=>{
  const old={document:globalThis.document,fetch:globalThis.fetch};let calls=0;
  const node={addEventListener(){},append(){},value:'all'};globalThis.document={querySelector:()=>({querySelector:()=>node}),createElement:()=>({}),hidden:false};globalThis.fetch=()=>{calls++;throw Error('unexpected request');};
  try{mountHistoryData({isVisible:()=>false});assert.equal(calls,0);}finally{Object.assign(globalThis,old);}
});
test('default roots discover 2009 backfill archives and use its confirmed calendar',async t=>{
  const {root,platformRoot,runtime}=fixture(t);const archive=join(runtime,'history-archive/daily/sina-none');mkdirSync(archive,{recursive:true});mkdirSync(join(runtime,'history-backfill'),{recursive:true});
  writeFileSync(join(archive,'000001.csv'),header+line('2009-01-05')+line('2026-11-27'));
  writeFileSync(join(runtime,'history-backfill/calendar.json'),JSON.stringify({dates:['2009-01-05','2026-11-27','2026-11-30']}));
  const service=createHistoryCatalog({projectRoot:root,platformRoot,runtimeDir:runtime,now:()=>new Date('2026-11-28T12:00:00Z')});t.after(()=>service.cancel());service.start({scope:'local',expected_version:1});const result=await completed(service);assert.equal(result.effective_end,'2026-11-27');assert.equal(result.years[0].rows,1);assert.match(result.datasets[0].location_label,/原价历史档案/);
});
test('volume in shares and hands is not combined into a single dataset',async t=>{
  const {service,cache}=fixture(t);const unitHeader=header.trim()+',volume_unit\n';writeFileSync(join(cache,'000001.csv'),unitHeader+line().trim()+',shares\n'+line().trim()+',hands\n');service.start({scope:'managed',expected_version:1});const result=await completed(service);assert.equal(result.total,2);assert.deepEqual(new Set(result.datasets.map(row=>row.volume_unit)),new Set(['shares','hands']));assert.ok(result.datasets.every(row=>row.rows===1));
});
test('verified convertible bonds are excluded from stock counts while existing source files stay intact',async t=>{
  const {service,cache,runtime}=fixture(t);const path=join(cache,'810011.csv'),before=header+line('2025-01-02','810011');writeFileSync(path,before);mkdirSync(join(runtime,'history-backfill'),{recursive:true});writeFileSync(join(runtime,'history-backfill/universe.json'),JSON.stringify({excluded_stocks:[{code:'810011',exclusion:{type:'convertible_bond'}}]}));service.start({scope:'local',expected_version:1});const result=await completed(service);assert.equal(result.summary.stocks,0);assert.equal(result.audit.excluded.length,1);assert.equal(readFileSync(path,'utf8'),before);
});
