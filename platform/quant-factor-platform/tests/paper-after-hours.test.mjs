import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AFTER_HOURS_SOURCE,createAfterHoursOverlay,validateAfterHours} from '../paper-after-hours.mjs';

const record=(date='2026-01-05',shares=100,close=10)=>({date,volume_shares:shares,amount_yuan:shares*close,unadjusted_close:close});
const sidecar=(changes={})=>({schema:'mquant.after-hours.v1',code:'688981',year:2026,source:AFTER_HOURS_SOURCE,status:'ok',adjust:'none',volume_unit:'shares',amount_unit:'yuan',as_of:'2026-12-04',received_at:'2026-12-05T11:00:00+08:00',rows:[record()],...changes});
function fixture(run) {
  const runtimeRoot=mkdtempSync(join(tmpdir(),'after-hours-'));
  const path=join(runtimeRoot,'after-hours/2026/688981.json');mkdirSync(join(path,'..'),{recursive:true});
  const write=value=>writeFileSync(path,typeof value==='string'?value:JSON.stringify(value));
  const overlay=createAfterHoursOverlay({runtimeRoot});
  const feed=(adjust='none')=>({meta:{executionAllowed:false,warnings:[]},symbols:[{code:'688981',day:[{d:'2026-01-05',o:9,h:11,l:8,c:10,v:90,amount:90000},{d:'2026-01-06',o:9,h:11,l:8,c:10,v:100,amount:100000}],min:[{t:'2026-01-05 15:00',v:10}],quote:{last:10},provenance:{adjust,strategyEligible:false}}]});
  try {run({write,overlay,feed});}finally{rmSync(runtimeRoot,{recursive:true,force:true});}
}

test('supplement converts shares to hands without changing daily totals, prices, quotes or minutes',()=>fixture(({write,overlay,feed})=>{
  write(sidecar());const input=feed(),snapshot=structuredClone(input),result=overlay(input),stock=result.symbols[0];
  assert.equal(stock.day[0].afterHoursVolume,1);assert.equal(stock.day[0].afterHoursAmount,1000);
  for(const key of ['o','h','l','c','v','amount'])assert.equal(stock.day[0][key],snapshot.symbols[0].day[0][key]);
  assert.deepEqual(stock.quote,snapshot.symbols[0].quote);assert.deepEqual(stock.min,snapshot.symbols[0].min);
  assert.equal(stock.day[1].afterHoursVolume,undefined);assert.deepEqual(stock.provenance.afterHoursCoverage,{known:1,total:2,sourceRows:1,conflicts:0});
  assert.equal(result.meta.executionAllowed,false);assert.equal(stock.provenance.strategyEligible,false);
}));

test('adjusted historical prices remain adjusted while independent after-hours fields use real shares/yuan',()=>fixture(({write,overlay,feed})=>{
  write(sidecar());const input=feed('qfq');input.symbols[0].day[0].c=5;
  const stock=overlay(input).symbols[0];assert.equal(stock.day[0].c,5);assert.equal(stock.day[0].afterHoursAmount,1000);
}));

test('raw close or existing-field conflicts leave original bars intact and warn',()=>fixture(({write,overlay,feed})=>{
  write(sidecar());const input=feed();input.symbols[0].day[0].c=12;
  const result=overlay(input);assert.equal(result.symbols[0].day[0].afterHoursVolume,undefined);assert.match(result.meta.warnings.join(' '),/冲突/);
  const second=feed();second.symbols[0].day[0].afterHoursVolume=99;
  assert.equal(overlay(second).symbols[0].day[0].afterHoursAmount,undefined);
}));

test('prebuilt months sum only when every component day has known values; explicit zeros count',()=>fixture(({write,overlay,feed})=>{
  const make=()=>{const value=feed();value.symbols[0].monthly=[{d:'2026-01-05',c:10,v:190}];return value;};
  write(sidecar());assert.equal(overlay(make()).symbols[0].monthly[0].afterHoursAmount,null);
  write(sidecar({rows:[record(),record('2026-01-06',0)]}));
  const monthly=overlay(make()).symbols[0].monthly[0];assert.equal(monthly.afterHoursAmount,1000);assert.equal(monthly.afterHoursVolume,1);assert.equal(monthly.v,190);
}));

test('missing, corrupt or mismatched sidecars cannot break the primary feed',()=>fixture(({write,overlay,feed})=>{
  assert.equal(overlay(feed()).symbols[0].day[0].c,10);
  for(const invalid of ['bad-json',sidecar({code:'000001'}),sidecar({volume_unit:'hands'}),sidecar({rows:[record(),record()]})]){
    write(invalid);const result=overlay(feed());assert.equal(result.symbols[0].day[0].afterHoursAmount,undefined);assert.match(result.meta.warnings.join(' '),/未载入/);
  }
}));

test('unavailable source values never become zeros and files never leak into minute-only feeds',()=>fixture(({write,overlay,feed})=>{
  write(sidecar({rows:[]}));assert.equal(overlay(feed()).symbols[0].day[0].afterHoursVolume,undefined);
  const input=feed();input.symbols[0].day=[];assert.equal(overlay(input).symbols[0].provenance.afterHoursSource,undefined);
}));

test('strict validation rejects invalid amounts, future bars, noninteger shares and out-of-order rows',()=>{
  for(const rows of [[{...record(),amount_yuan:9999}],[record('2026-12-07')],[record('2026-01-05',.5)],[record('2026-01-06'),record()]])assert.throws(()=>validateAfterHours(sidecar({rows}),'688981'),/盘后/);
});
