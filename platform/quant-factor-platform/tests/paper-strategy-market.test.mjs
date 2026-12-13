import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createPaperStrategyMarket,readStrategyMinutes} from '../paper-strategy-market.mjs';

const now=()=>new Date('2026-12-13T09:00:00Z');
const daily=code=>({code,name:'测试股票',prevClose:10,quote:{last:11,open:10,high:11,low:10,volume:1,amount:1000},day:[{d:'2026-12-11',o:10,h:11,l:10,c:11,v:1}],min:[],depth:{asks:[],bids:[]},provenance:{daily:'mquant.unified.daily.raw',quote:'historical.close',sourceDate:'2026-12-11',sourceTime:null,adjust:'none'}});
const minute=(code='000001')=>({received_at:'2026-12-13T16:00:00+08:00',data:{code,source:'eastmoney.minute',source_time:'2026-12-11T15:00:00+08:00',adjust:'none',count:1,rows:[{time:'2026-12-11T15:00:00+08:00',open:10,high:11,low:10,close:11,volume_shares:10000,amount_yuan:110000}]}});
function fixture(fn){const root=mkdtempSync(join(tmpdir(),'strategy-market-')),calls=[];let codes=['000001','600519'];const market={get:(mode,options)=>{calls.push({mode,options});return {symbols:options.codes.map(daily)};}},demand={status:()=>({ready:true,enabled:true,accountId:'fixture',poolRevision:codes.join('-'),codes,targetCount:codes.length})},api=createPaperStrategyMarket({projectRoot:root,market,demand,now});const save=(path,data)=>{const full=join(root,'outputs/live-market-data/intraday-trial',path);mkdirSync(join(full,'..'),{recursive:true});writeFileSync(full,JSON.stringify(data));return full;};try{return fn({api,calls,save,set:value=>{codes=value;},market,demand});}finally{rmSync(root,{recursive:true,force:true});}}

test('strategy market reuses one published daily batch and the existing minute cache with correct units',()=>fixture(({api,calls,save})=>{
  const path=save('minute-cache/000001.json',minute()),before=readFileSync(path,'utf8'),feed=api.get();
  assert.deepEqual(calls,[{mode:'a-share-unified',options:{codes:['000001','600519']}}]);assert.deepEqual(feed.watchlist,['000001','600519']);
  assert.equal(feed.symbols[0].min[0].v,100);assert.equal(feed.symbols[0].min[0].amount,110000);assert.equal(feed.symbols[0].provenance.minute,'eastmoney.minute');
  assert.deepEqual(feed.meta.coverage,{total:2,daily:2,quotes:0,minutes:1,freshQuotes:0,freshMinutes:0});assert.equal(feed.meta.executionAllowed,false);assert.equal(feed.symbols[0].provenance.strategyEligible,false);
  assert.equal(readFileSync(path,'utf8'),before);
}));

test('older quote cannot replace newer daily history and account switching removes old symbols immediately',()=>fixture(({api,save,set})=>{
  save('quote-lane/quote-cache/sina-000001.json',{received_at:'2026-12-11T16:00:00+08:00',data:{code:'000001',name:'旧报价',source:'sina.quote',adjust:'none',source_time:'2026-12-04T15:00:00+08:00',open:10,high:12,low:10,last:12,previous_close:10,volume_shares:100,amount_yuan:1200,bids:[],asks:[]}});
  assert.equal(api.get().symbols[0].quote.last,11);set(['600519']);assert.deepEqual(api.get().watchlist,['600519']);
}));

test('invalid minute data is excluded without discarding valid daily history',()=>fixture(({api,save})=>{
  const wrong=minute('600519');save('minute-cache/000001.json',wrong);const feed=api.get();assert.equal(feed.symbols[0].min.length,0);assert.match(feed.symbols[0].provenance.componentErrors.join(''),/不符/);assert.equal(feed.symbols[0].day.length,1);
  for(const mutate of [m=>{m.data.adjust='qfq';},m=>{m.data.rows[0].volume_shares=-1;},m=>{m.data.rows[0].time='2026-12-14T15:00:00+08:00';},m=>{m.data.rows.push(m.data.rows[0]);m.data.count=2;}]){const value=minute();mutate(value);assert.throws(()=>readStrategyMinutes(value,'000001',now()));}
}));

test('empty strategy caches and unavailable accounts remain explicit failures',()=>fixture(({api,market,demand})=>{
  market.get=()=>{throw Error('not ready');};assert.throws(()=>api.get(),/尚无可展示缓存/);
  demand.status=()=>({ready:false,reason:'策略尚未创建'});assert.throws(()=>api.get(),/策略尚未创建/);
}));
