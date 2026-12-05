import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPaperMarket} from '../paper-market.mjs';
import {createPaperReplay,newReplay} from '../paper-replay.mjs';
import {auditReplay} from '../paper-account.mjs';
import {createSourceRefresh} from '../source-refresh.mjs';
import {paperWriteAllowed} from '../paper-request-policy.mjs';
import {terminal} from './paper-terminal-harness.mjs';

const ids=['000001','600036','600519'],today=new Date('2026-12-02T17:00:00+08:00');
function fixture(fn) {
  const root=mkdtempSync(join(tmpdir(),'paper-source-isolation-'));
  const write=(p,v)=>{const full=join(root,p);mkdirSync(join(full,'..'),{recursive:true});writeFileSync(full,typeof v==='string'?v:JSON.stringify(v));};
  const lib={version:4,stocks:ids.map((code,i)=>({code,name:['平安银行','招商银行','贵州茅台'][i],daily:true,quote:true,minute:true}))};
  write('platform/quant-factor-platform/config/stock-library.json',lib);
  const rows=Array.from({length:45},(_,i)=>({date:new Date(Date.UTC(2026,9,i+1)).toISOString().slice(0,10),open:10,high:11,low:9,close:10,volume_shares:1000000,amount_yuan:null}));
  const cache=code=>({schema:'paper-independent-daily-cache.v1',code,source:'sina.daily.raw',adjust:'none',volume_unit:'share',amount_unit:'yuan',pool_version:4,received_at:'2026-12-02T17:00:00+08:00',as_of:rows.at(-1).date,count:rows.length,rows});
  const cachePath=code=>'outputs/live-market-data/providers/sina/daily-raw/cache/'+code+'.json';
  const market=createPaperMarket({projectRoot:root,now:()=>today});
  const prepare=()=>ids.forEach(code=>write(cachePath(code),cache(code)));
  const api=createPaperReplay({projectRoot:root,market,now:()=>today});
  const tdx=()=>ids.map(code=>({code,name:code,provenance:{daily:'tdx.local.daily',adjust:'none'},day:rows.map(r=>({d:r.date,o:r.open,h:r.high,l:r.low,c:r.close,v:r.volume_shares/100,amount:r.amount_yuan}))}));
  try{return fn({root,write,market,prepare,api,lib,rows,cache,cachePath,tdx});}finally{rmSync(root,{recursive:true,force:true});}
}
test('fresh install has a normal empty account and guided, separate missing-source errors',()=>fixture(f=>{
  assert.equal(f.api.status().available,false);
  for(const source of ['sina-daily','tdx-history'])assert.throws(()=>f.market.get(source),e=>e.code==='SOURCE_NOT_READY'&&e.status===409&&!/ENOENT|stat |outputs\//.test(e.message));
  assert.throws(()=>f.api.begin({source:'sina',codes:ids}),/独立历史/);
  for(const source of ['__proto__','constructor'])assert.throws(()=>f.api.begin({source,codes:ids}),/独立历史/);
}));

test('Sina history includes quote-only stocks without changing the TDX daily pool',()=>fixture(f=>{
  f.lib.stocks[2].daily=false;f.write('platform/quant-factor-platform/config/stock-library.json',f.lib);f.prepare();
  const feed=f.market.get('sina-daily');assert.equal(feed.meta.requested,3);assert.equal(feed.meta.available,3);assert.ok(feed.symbols.some(s=>s.code===ids[2]));
  const lib=JSON.parse(readFileSync(join(f.root,'platform/quant-factor-platform/config/stock-library.json'),'utf8'));assert.equal(lib.stocks.filter(s=>s.daily).length,2);assert.equal(lib.version,4);
}));
test('Sina raw history opens a portfolio with TDX missing or corrupted and never reads adjusted cache',()=>fixture(f=>{
  f.prepare();f.write('outputs/live-market-data/tdx-history/latest.json','BROKEN');f.write('outputs/live-market-data/cache/000001.json','BROKEN');
  const v=f.api.begin({source:'sina-daily',codes:ids});assert.equal(v.source,'sina.daily.raw');assert.equal(v.sourceId,'sina-daily');assert.equal(v.integrity.ok,true);assert.equal(v.feed.symbols.length,3);
  for(const s of v.feed.symbols){assert.equal(s.provenance.daily,'sina.daily.raw');assert.equal(s.provenance.adjust,'none');assert.equal(s.day.at(-1).d,v.date);}
  const h=v.dataHash;f.write(f.cachePath('000001'),{...f.cache('000001'),rows:[]});assert.equal(f.api.status().dataHash,h);assert.equal(f.api.status().integrity.ok,true);
}));
test('source binding rejects relabelled/adjusted caches and incompatible pool versions',()=>fixture(f=>{
  for(const patch of [{source:'tdx.local.daily'},{adjust:'qfq'},{volume_unit:'lot'},{pool_version:999}]){f.write(f.cachePath('000001'),{...f.cache('000001'),...patch});assert.throws(()=>f.market.get('sina-daily'),/尚无新浪独立/);}
  f.prepare();assert.equal(f.market.get('sina-daily').symbols[0].day[0].v,10000);
}));
test('different providers produce different bound hashes, mixed portfolios and tampered source fail',()=>fixture(f=>{
  f.prepare();const raw=f.market.get('sina-daily').symbols[0],tdx=f.tdx()[0];const a=newReplay(raw,{today:'2026-12-02'}),b=newReplay(tdx,{today:'2026-12-02'});assert.notEqual(a.dataHash,b.dataHash);a.source='tdx.local.daily';assert.equal(auditReplay(a).ok,false);
  const fake=createPaperReplay({projectRoot:f.root,market:{get:()=>({symbols:[raw,f.tdx()[1]]})},now:()=>today});assert.throws(()=>fake.begin({source:'sina-daily',codes:ids.slice(0,2)}),/来源或复权/);
}));
test('new Sina accounts preserve existing TDX files and still support orders, T+1, fills and restore',()=>fixture(f=>{
  f.prepare();const api=createPaperReplay({projectRoot:f.root,market:{get:s=>s==='tdx-history'?{symbols:f.tdx()}:f.market.get(s)},now:()=>today});
  const old=api.begin({source:'tdx-history',code:ids[0]}),oldPath=join(f.root,'outputs/live-market-data/paper-replay',old.id+'.json'),bytes=readFileSync(oldPath,'utf8');
  let v=api.begin({source:'sina-daily',codes:ids,expected_id:old.id,expected_revision:old.revision});const action=b=>api.action({id:v.id,expected_revision:v.revision,...b});
  v=action({action:'order',code:ids[0],side:'buy',price:10,qty:100});v=action({action:'step'});assert.equal(v.trades.length,1);assert.equal(v.positions[ids[0]].availableToday,0);assert.equal(v.integrity.ok,true);assert.equal(readFileSync(oldPath,'utf8'),bytes);
  const restarted=createPaperReplay({projectRoot:f.root,market:f.market,now:()=>today});assert.equal(restarted.status().source,'sina.daily.raw');assert.equal(restarted.status().integrity.ok,true);
}));
test('TDX configuration failure does not block source options or independent daily dispatch',()=>{
  let started=false;const fail=()=>{throw Error('TDX unavailable');};const lib={version:4,stocks:[{code:ids[0],daily:true,quote:true}]};
  const api=createSourceRefresh({library:()=>lib,sourceCatalog:{status:fail},tdx:{status:fail},tdxHistory:{status:fail},independentDaily:{status:()=>({source:'sina-daily',active:false}),start:()=>{started=true;return {accepted:true};}}});
  assert.ok(api.options().sources.some(s=>s.id==='sina-daily'));assert.equal(api.start({source:'sina-daily',expected_pool_version:4,expected_source_revision:999}).accepted,true);assert.equal(started,true);
});
test('UI retains selected Sina source through preparation and creates from that source',async()=>{
  const result=fixture(f=>{f.prepare();return {feed:f.market.get('sina-daily')};});
  const t=terminal();t.load(result.feed);t.run("bridge.source='sina-daily';");
  t.context.fetch=async()=>({ok:true,json:async()=>({available:false})});await t.run('preparePortfolioReplay()');assert.equal(t.run('bridge.source'),'sina-daily');assert.equal(t.nodes.get('portfolioDefaults').disabled,false);assert.equal(t.nodes.get('portfolioSetup').open,true);
  t.run("replayUI.portfolioSelection=['000001','600036'];renderPortfolioControls(false)");assert.equal(t.nodes.get('portfolioBegin').disabled,false);let submitted;
  t.context.fetch=async(url,options)=>{if(options?.method==='POST'){submitted=JSON.parse(options.body);return {ok:false,json:async()=>({error:'test stops before persistence'})};}return {ok:true,json:async()=>({available:false})};};
  await t.run('beginPortfolioReplay()');assert.equal(submitted.source,'sina-daily');assert.deepEqual(submitted.codes,ids.slice(0,2));
});
test('401 is shown as login expiration and disables creation, rather than an account integrity error',async()=>{
  const t=terminal();t.context.fetch=async()=>({status:401,ok:false,json:async()=>({error:'未登录'})});await t.run('refreshPaperOverview()');
  assert.equal(t.nodes.get('paperLoginNotice').hidden,false);assert.equal(t.nodes.get('overviewNewPortfolio').disabled,true);assert.equal(t.nodes.get('overviewIntegrity').textContent,'请先登录');assert.doesNotMatch(t.nodes.get('overviewScope').textContent,/保留上次读取结果/);assert.match(t.nodes.get('paperLoginLink').href,/returnTo=/);
});
test('starting another account from an active TDX replay retains that selected provider',async()=>{
  const input=fixture(f=>{const api=createPaperReplay({projectRoot:f.root,market:{get:()=>({symbols:f.tdx()})},now:()=>today});const view=api.begin({source:'tdx-history',code:ids[0]});return {view,feed:{meta:{mode:'tdx-history',source:'通达信历史日线'},symbols:f.tdx().map(s=>({...s,prevClose:10,quote:{last:10,open:10,high:11,low:9}})),defaultSymbol:ids[0]}};});
  const t=terminal();t.context.view=input.view;t.run('applyReplay(view)');t.context.fetch=async()=>({ok:true,json:async()=>input.feed});await t.run('preparePortfolioReplay()');assert.equal(t.run('bridge.source'),'tdx-history');assert.equal(t.nodes.get('marketSource').value,'tdx-history');assert.equal(t.run('bootState.error'),null);assert.equal(t.nodes.get('replayBegin').disabled,false);
});
test('remote writes require opt-in and the configured origin; forged forwarded headers never grant access',()=>{
  const req={socket:{remoteAddress:'10.0.0.3'},headers:{host:'quant.example',origin:'https://quant.example','x-forwarded-for':'127.0.0.1'}};
  assert.equal(paperWriteAllowed(req),false);assert.equal(paperWriteAllowed(req,{remoteEnabled:true,publicOrigin:'https://quant.example'}),true);
  assert.equal(paperWriteAllowed({...req,headers:{...req.headers,origin:'https://other.example'}},{remoteEnabled:true,publicOrigin:'https://quant.example'}),false);
  assert.equal(paperWriteAllowed({...req,headers:{host:'quant.example'}},{remoteEnabled:true,publicOrigin:'https://quant.example'}),false);
  assert.equal(paperWriteAllowed({socket:{remoteAddress:'127.0.0.1'},headers:{host:'127.0.0.1:5555'}}),true);
});
