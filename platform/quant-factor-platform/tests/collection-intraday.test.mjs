import test from 'node:test';
import assert from 'node:assert/strict';
import {collectionIntradayView,renderCollectionIntraday} from '../assets/collection-intraday.js';

const sample=()=>({automatic_enabled:true,automation_sealed:false,minute_codes:['000001'],lanes:{minute:{state:'sample_available',coverage:1,total:1,fresh:0,target_seconds:60}},minutes:[{code:'000001',current_ok:true,data:{source_time:'2026-12-11T15:00:00+08:00'}}],scheduler:{waiting_for_session:true,next_session_at:'2026-12-14T01:30:00.000Z'}});
test('enabled weekend minutes show next opening and saved data date while paused and sealed states stay distinct',()=>{
 const status=sample(),view=collectionIntradayView(status);
 assert.match(view.state,/已开启.*等待开盘/);assert.match(view.summary,/最近取得 1\/1只/);assert.match(view.dates,/2026-12-11/);assert.match(view.schedule,/2026\/12\/14 09:30:00/);
 assert.match(collectionIntradayView({...status,automatic_enabled:false}).state,/已暂停/);
 assert.match(collectionIntradayView({...status,automation_sealed:true}).state,/已封存/);
 assert.match(collectionIntradayView({...status,minutes:[]}).dates,/尚无/);
});
test('backend focus restores controls and copy without inferring a seal from daily-priority styling',()=>{
 const nodes=new Map(),classes=new Set(['daily-first']);
 const root={classList:{toggle(name,on){if(on)classes.add(name);else classes.delete(name);}},querySelector(selector){if(!nodes.has(selector))nodes.set(selector,{textContent:''});return nodes.get(selector);}};
 renderCollectionIntraday(root,sample());assert.ok(classes.has('daily-first'));assert.ok(classes.has('intraday-open'));
 assert.doesNotMatch(nodes.get('[data-collection-copy="stock-note"]').textContent,/封存/);
 assert.match(nodes.get('[data-workspace="intraday-dates"]').textContent,/2026-12-11/);
 renderCollectionIntraday(root,{...sample(),automation_sealed:true});assert.equal(classes.has('intraday-open'),false);
 assert.match(nodes.get('[data-collection-copy="stock-help"]').textContent,/只读/);
});
