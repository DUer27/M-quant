import test from 'node:test';
import assert from 'node:assert/strict';
import {combineSinaFeeds} from '../paper-market.mjs';
import {terminal} from './paper-terminal-harness.mjs';

function fixtures() {
  const stocks=[{code:'000001',name:'test'}];
  const q={code:'000001',name:'test',prevClose:20,quote:{last:21,open:20,high:22,low:19,volume:1,amount:2100},day:[],min:[{t:'2026-12-01 09:31',o:20,h:22,l:19,c:21,p:21,v:1,amount:2100}],depth:{asks:[[21.01,1]],bids:[[20.99,2]]},provenance:{quote:'sina.quote',minute:'sina.minute',adjust:'none',sourceDate:'2026-12-01',sourceTime:'2026-12-01T09:31:00+08:00',receivedAt:'2026-12-01T09:31:01+08:00',minuteLastTime:'2026-12-01 09:31',minuteReceivedAt:'2026-12-01T09:31:01+08:00'}};
  const h={code:'000001',name:'test',prevClose:9,quote:{last:10,open:9,high:11,low:8,volume:1,amount:1000},day:[{d:'2026-11-30',o:8,h:10,l:7,c:9,v:1},{d:'2026-12-01',o:9,h:11,l:8,c:10,v:1}],min:[],depth:{asks:[],bids:[]},provenance:{quote:'historical.close',daily:'sina.daily.qfq',adjust:'qfq',sourceDate:'2026-12-01',sourceTime:null,receivedAt:null}};
  return {stocks,network:{meta:{poolVersion:3,warnings:[]},symbols:[q]},history:{meta:{poolVersion:3,warnings:[]},symbols:[h]},poolVersion:3,sourceRevision:1};
}
test('combined view preserves exact original prices and different adjustment metadata without rescaling or appending quotes',()=>{
  const f=fixtures(),before=JSON.stringify(f),r=combineSinaFeeds(f),s=r.symbols[0];
  assert.equal(s.quote.last,21);assert.equal(s.day.at(-1).c,10);assert.equal(s.min[0].c,21);assert.equal(s.provenance.dailyAdjust,'qfq');assert.equal(s.provenance.minuteAdjust,'none');assert.equal(s.provenance.adjust,'by_series');assert.equal(JSON.stringify(f),before);assert.deepEqual(r.meta.coverage,{quotes:1,minutes:1,daily:1,total:1});assert.equal(r.meta.executionAllowed,false);assert.equal(s.provenance.strategyEligible,false);
});
test('one selection exposes all periods while minute reference never uses an adjusted daily close',()=>{
  const r=combineSinaFeeds(fixtures()),t=terminal();assert.equal(t.load(r),true);t.flush();
  assert.equal(t.run('JSON.stringify(availableTimeframes(market.get(state.code)))'),'["分时","1分","日","周","月","季","年"]');
  for(const tf of ['日','周','月','季','年']){t.context.tf=tf;t.run('setTimeframe(tf)');assert.equal(t.run('state.data.adjust'),'qfq');assert.match(t.nodes.get('chartBasis').textContent,/前复权/);}
  t.run("setTimeframe('分时')");assert.equal(t.run('state.data.prevClose'),20);assert.equal(t.run('state.data.adjust'),'none');assert.match(t.nodes.get('chartBasis').textContent,/不复权/);t.run("setTimeframe('1分')");assert.equal(t.run('state.data.bars[0].h'),22);t.flush();t.balanced();assert.equal(t.stored.size,0);
});
test('partial inputs keep missing components explicit, not filled using another provider',()=>{
  const f=fixtures();let r=combineSinaFeeds({...f,history:undefined});assert.equal(r.symbols[0].day.length,0);assert.match(r.symbols[0].provenance.componentErrors.join(' '),/日线未接入/);
  r=combineSinaFeeds({...f,network:undefined});assert.equal(r.symbols[0].quote.last,10);assert.equal(r.symbols[0].provenance.quote,'historical.close');assert.equal(r.symbols[0].min.length,0);assert.equal(r.meta.coverage.quotes,0);assert.match(r.symbols[0].provenance.componentErrors.join(' '),/历史收盘/);
  assert.throws(()=>combineSinaFeeds({...f,network:undefined,history:undefined}),/无可用/);
});
test('mixed identity, provider, pool version or adjustment is rejected rather than stitched',()=>{
  let f=fixtures();f.history.symbols[0].provenance.daily='tdx.local.daily';assert.throws(()=>combineSinaFeeds(f),/来源/);
  f=fixtures();f.network.symbols[0].provenance.adjust='qfq';assert.throws(()=>combineSinaFeeds(f),/口径/);
  f=fixtures();f.history.meta.poolVersion=4;assert.throws(()=>combineSinaFeeds(f),/版本/);
  f=fixtures();f.history.symbols[0].code='600519';const r=combineSinaFeeds(f);assert.equal(r.symbols[0].day.length,0);
});
test('refresh refuses daily history time regression without changing the loaded composite',()=>{
  const f=fixtures(),t=terminal();t.load(combineSinaFeeds(f));f.history.symbols[0].provenance.sourceDate='2026-11-30';f.history.symbols[0].day.pop();t.context.bad=combineSinaFeeds(f);assert.equal(t.run('applyFeed(bad).ok'),false);assert.equal(t.run('market.get(state.code).bars.length'),2);
});

test('additional quote stocks can display raw Sina history without relabeling it as adjusted or replacing existing qfq',()=>{
  const f=fixtures(),raw=structuredClone(f.history);raw.symbols[0].provenance.daily='sina.daily.raw';raw.symbols[0].provenance.adjust='none';raw.symbols[0].day[1].c=10.5;
  const full=combineSinaFeeds({...f,rawHistory:raw});assert.equal(full.symbols[0].day[1].c,10);assert.equal(full.symbols[0].provenance.dailyAdjust,'qfq');
  const fallback=combineSinaFeeds({...f,history:undefined,rawHistory:raw}),s=fallback.symbols[0];assert.equal(s.day[1].c,10.5);assert.equal(s.provenance.daily,'sina.daily.raw');assert.equal(s.provenance.dailyAdjust,'none');assert.equal(s.provenance.adjust,'none');
  const t=terminal();assert.equal(t.load(fallback),true);t.run("setTimeframe('月');draw()");assert.match(t.nodes.get('chartBasis').textContent,/不复权/);assert.equal(t.stored.size,0);t.balanced();
  raw.meta.poolVersion=4;assert.throws(()=>combineSinaFeeds({...f,history:undefined,rawHistory:raw}),/版本/);
});
