import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID,createHash} from 'node:crypto';
import {runMarketScreen,validateMarketScreenQuery} from '../paper-market-screen-worker.mjs';
import {createPaperMarketScreen} from '../paper-market-screen.mjs';
import {createPaperAccountSetup} from '../paper-account-setup.mjs';
import {createPaperDesk} from '../paper-desk.mjs';
import {computeKlineFactors} from '../backtest/kline-factors.mjs';
import {rankKlineCandidates} from '../backtest/adapters/kline-confirmation.mjs';
import {deskUI} from './paper-desk-ui-harness.mjs';
import {buildDailyWarehouse} from '../daily-warehouse-builder.mjs';
import {createScreenCoverage} from '../paper-screen-coverage.mjs';
import {paperHash} from '../paper-execution.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
function fixture(fn){
  const root=mkdtempSync(join(tmpdir(),'mquant-market-screen-')),runtime=join(root,'outputs/live-market-data'),calendar=[];
  for(let ms=Date.parse('2026-01-05');calendar.length<132;ms+=86400000){const d=new Date(ms);if(![0,6].includes(d.getUTCDay()))calendar.push(d.toISOString().slice(0,10));}
  const day=calendar[129],stocks={},receipts={},library=[],members=[];
  const put=(path,data)=>{mkdirSync(join(path,'..'),{recursive:true});const bytes=JSON.stringify(data);writeFileSync(path,bytes);return hash(bytes);};
  for(let i=0;i<82;i++){
    const code=String(600000+i),name='合成测试'+i,security='sh.'+code;
    const rows=calendar.slice(0,130).map((d,t)=>{const c=10+t*.03+i*.002,o=c*.99,v=1000000+t*10000+i*1000;return {d,o,h:c*1.001,l:o*.999,c,volume_shares:v,amount:v*c,source:'synthetic-test-only'};});
    const base={schema:'mquant.unified-history.v1',provider:'mquant.unified.daily.raw',code,name,adjust:'none',volume_unit:'shares',amount_unit:'yuan',target_start:calendar[0],as_of:day,count:rows.length,rows};
    const fingerprint={base:put(join(runtime,'unified-history',code+'.json'),base),overlay:null};receipts[code]={code,name,checked_through:day,data_date:day,rows:130,fingerprint};library.push({code,name});members.push({code:security,updateDate:day});
    stocks[code]={name,security,ipoDate:calendar[0],outDate:null,adjustments:[],evidence:{adjustments:{parameters:{end_date:day}}},bars:rows.map(row=>({date:row.d,code:security,adjustflag:'3',tradestatus:'1',isST:'0',open:row.o,high:row.h,low:row.l,close:row.c,preclose:row.c,volume:row.volume_shares,amount:row.amount}))};
  }
  put(join(runtime,'calendar.json'),{dates:calendar});put(join(runtime,'paper-market/daily-records.json'),{schema:'mquant.paper-daily-records.v1',target:day,codes:receipts});put(join(root,'platform/quant-factor-platform/config/stock-library.json'),{version:1,stocks:library});
  const snapshot={calendar:calendar.slice(0,130),stocks,universe:{id:'csi300',expectedMemberCount:82},period:{start:day,end:day},memberships:{[day]:{versionDates:[day],members}}};
  const saveSnapshot=()=>{const sha=hash(JSON.stringify(snapshot));put(join(root,'outputs/core-backtest/snapshots',sha,'data.json'),snapshot);put(join(root,'outputs/core-backtest/latest-snapshot.json'),{snapshotId:sha,sha256:sha,period:snapshot.period});};saveSnapshot();
  const query={strategy_id:'kline_assisted_confirmation',price_basis:'original_adjusted',as_of:day,top_n:30,request_id:'screen-fixture'},now=()=>new Date('2026-12-12T14:00:00Z'),run=()=>runMarketScreen({projectRoot:root,id:randomUUID(),query,now:now().toISOString()});
  return Promise.resolve().then(()=>fn({root,day,calendar,snapshot,saveSnapshot,query,now,run,runtime,put})).finally(()=>rmSync(root,{recursive:true,force:true}));
}

test('paper data augments archived dates, respects publication hashes and rejects damaged supplements',()=>fixture(({root,day,snapshot,put,run,runtime,now,calendar,saveSnapshot})=>{
  const c=createScreenCoverage({projectRoot:root,now});
  const data=structuredClone(snapshot);
  data.schema='paper.screen-reference.v1';data.source='baostock';
  data.universe.expectedMemberCount=300;
  const members=data.memberships[day].members;
  while(members.length<300)members.push({code:'sh.'+(600000+members.length),updateDate:day});
  snapshot.memberships[calendar[128]]={versionDates:[calendar[128]],members:snapshot.memberships[day].members.map(m=>({...m,updateDate:calendar[128]}))};
  delete snapshot.memberships[day];saveSnapshot();
  assert.equal(c().latestAvailableDate,calendar[128]);
  for(const s of Object.values(data.stocks))for(const bar of s.bars){delete bar.open;delete bar.volume;delete bar.amount;}
  const dir=join(runtime,'paper-screen-sync');
  const key=hash(JSON.stringify(data)),file=join(dir,'snapshots',key+'.json');
  put(file,data);put(join(dir,'manifest.json'),{schema:data.schema,snapshotId:key,period:data.period});
  assert.deepEqual(c().availableDates.map(e=>e.date),[day,calendar[128]]);
  const r=run();
  assert.equal(r.universe.eligible,82);
  assert.equal(r.provenance.priceSource,'paper-daily');
  assert.equal(r.provenance.referenceId,key);
  buildDailyWarehouse({projectRoot:root,now:new Date(day+'T19:00:00+08:00')});
  const indexed=runMarketScreen({projectRoot:root,id:r.id,query:r.query,now:r.createdAt});
  assert.deepEqual(indexed,r);
  assert.throws(()=>runMarketScreen({projectRoot:root,id:r.id,query:r.query,now:r.createdAt,
    onProgress:()=>put(file,{...data,source:'changed'})}),/SHA/);
  put(file,data);
  const basePath=join(runtime,'unified-history/600000.json');
  const base=JSON.parse(readFileSync(basePath));base.rows.at(-1).c-=.01;put(basePath,base);
  assert.equal(run().universe.eligible,81);
  put(file,{...data,source:'unverified'});
  assert.match(c().error,/SHA/);
  assert.equal(c().latestAvailableDate,calendar[128]);
  assert.throws(run,/SHA/);
}));

test('strict market selection equals the original adjusted Kline formula and candidate ranking',()=>fixture(({snapshot,day,run})=>{
  const actual=run(),expected=rankKlineCandidates(computeKlineFactors(snapshot,day,Object.keys(snapshot.stocks)).rows).slice(0,30);
  assert.equal(actual.universe.eligible,82);assert.equal(actual.blocker,null);assert.deepEqual(actual.selected.map(row=>({code:row.code,score:row.score})),expected);assert.ok(actual.selected.every(row=>row.values.weighted_kline_score>=.62&&row.values.trend_context>=.45&&row.values.distribution_risk<=.62));
}));
test('missing adjustment evidence is excluded and future metadata bars cannot affect an earlier selection',()=>fixture(({snapshot,saveSnapshot,run,calendar})=>{
  snapshot.stocks['600000'].evidence.adjustments.parameters.end_date='2020-01-01';saveSnapshot();const before=run();assert.equal(before.universe.eligible,81);assert.ok(before.rejected.some(row=>row.code==='600000'&&row.reason.includes('复权')));
  for(const stock of Object.values(snapshot.stocks))stock.bars.push({...stock.bars.at(-1),date:calendar[130],close:999999});saveSnapshot();assert.deepEqual(run().selected,before.selected);
  for(const code of ['600001','600002'])snapshot.stocks[code].evidence.adjustments.parameters.end_date='2020-01-01';saveSnapshot();const short=run();assert.equal(short.universe.eligible,79);assert.match(short.blocker,/80只/);assert.equal(short.selected.length,0);
}));
test('missing historical membership and a cut-off outside published data cannot be guessed',()=>fixture(({snapshot,saveSnapshot,query,run})=>{
  delete snapshot.memberships[query.as_of];saveSnapshot();const result=run();assert.equal(result.selected.length,0);assert.match(result.blocker,/成分/);assert.equal(result.analysis.evaluated,false);assert.equal(result.matched,null);assert.equal(result.rejected.length,0);assert.equal(result.universe.dataChecked,0);query.as_of='2026-12-31';assert.throws(run,/超出/);
}));

test('available dates use actual membership and adjustment evidence rather than the archive heading',()=>fixture(({root,day,snapshot,saveSnapshot,now,calendar})=>{
  const coverage=createScreenCoverage({projectRoot:root,now});assert.equal(coverage().latestAvailableDate,day);
  snapshot.period.end=calendar[131];saveSnapshot();assert.equal(coverage().adjustedThrough,calendar[131]);assert.equal(coverage().latestAvailableDate,day);
  for(const stock of Object.values(snapshot.stocks))stock.evidence.adjustments.parameters.end_date='2020-01-01';saveSnapshot();assert.equal(coverage().latestAvailableDate,null);assert.deepEqual(coverage().availableDates,[]);
}));

test('a valid flat-price cross-section is evaluated and reports zero matches distinctly from missing data',()=>fixture(async({root,runtime,snapshot,saveSnapshot,now,put,run})=>{
  const pubPath=join(runtime,'paper-market/daily-records.json'),pub=JSON.parse(readFileSync(pubPath));
  for(const [code,stock]of Object.entries(snapshot.stocks)){
    for(const row of stock.bars)Object.assign(row,{open:10,high:10,low:10,close:10,preclose:10,volume:1000000,amount:10000000});
    const basePath=join(runtime,'unified-history',code+'.json'),base=JSON.parse(readFileSync(basePath));for(const row of base.rows)Object.assign(row,{o:10,h:10,l:10,c:10,volume_shares:1000000,amount:10000000});pub.codes[code].fingerprint.base=put(basePath,base);
  }put(pubPath,pub);saveSnapshot();const result=run();assert.equal(result.universe.eligible,82);assert.equal(result.analysis.evaluated,true);assert.equal(result.analysis.status,'no_match');assert.equal(result.matched,0);
  const folder=join(runtime,'paper-market-screen');mkdirSync(folder,{recursive:true});writeFileSync(join(folder,'latest.json'),JSON.stringify(result));const service=createPaperMarketScreen({projectRoot:root,now}),desk=createPaperDesk({projectRoot:root,now,timers:false});
  try{const t=await deskUI(desk,{marketScreen:service,now});assert.match(t.get('screenStatus').textContent,/已完成策略评估/);assert.match(t.get('screenSummary').textContent,/通过门槛 0只/);assert.doesNotMatch(t.get('screenSummary').textContent,/尚未评估/);assert.equal(t.get('screenUse').disabled,true);}finally{service.dispose();desk.dispose();}
}));

test('automatic date chooses the latest usable day, remains explicit and preserves retry identity',()=>fixture(async({root,runtime,day,calendar,query,now})=>{
  const pubPath=join(runtime,'paper-market/daily-records.json'),pub=JSON.parse(readFileSync(pubPath));pub.target=calendar[130];writeFileSync(pubPath,JSON.stringify(pub));
  const service=createPaperMarketScreen({projectRoot:root,now});let desk;
  try{
    const auto={...query};delete auto.as_of;service.start(auto);for(let i=0;i<500&&service.status().running;i++)await new Promise(resolve=>setTimeout(resolve,10));
    const completed=service.status();assert.equal(completed.state,'ready');assert.equal(completed.result.query.as_of,day);assert.equal(completed.result.dataDate,day);assert.equal(completed.coverage.historicalOnly,true);assert.equal(completed.coverage.gapTradingDays,1);assert.equal(service.start(auto).result.id,completed.result.id);
    const before=readFileSync(join(runtime,'paper-market-screen/latest.json'));assert.throws(()=>service.start({...query,as_of:calendar[130],request_id:'unavailable-date'}),/未进行策略评估/);assert.deepEqual(readFileSync(join(runtime,'paper-market-screen/latest.json')),before);
    desk=createPaperDesk({projectRoot:root,now,timers:false});const t=await deskUI(desk,{marketScreen:service,now});assert.equal(t.get('screenDate').value,day);assert.doesNotMatch(t.get('screenDate').innerHTML,new RegExp(calendar[130]));assert.match(t.get('screenDateHint').textContent,/历史截面/);assert.equal(t.calls.some(call=>call.options.method==='POST'),false);
  }finally{service.dispose();desk?.dispose();}
}));

test('old data failures do not erase the usable result or masquerade as zero strategy matches',()=>fixture(async({root,runtime,query,now,run})=>{
  const good=run(),folder=join(runtime,'paper-market-screen');mkdirSync(folder,{recursive:true});writeFileSync(join(folder,good.id+'.json'),JSON.stringify(good));
  const failed={...structuredClone(good),id:randomUUID(),dataDate:'2026-12-02',query:{...query,as_of:'2026-12-02',request_id:'old-data-failure'},universe:{...good.universe,sourceMembers:0,eligible:0},matched:0,selected:[],blocker:'缺少筛选日已核验沪深300成分'};
  delete failed.analysis;delete failed.checksum;failed.checksum=paperHash(failed);writeFileSync(join(folder,'latest.json'),JSON.stringify(failed));
  const service=createPaperMarketScreen({projectRoot:root,now}),desk=createPaperDesk({projectRoot:root,now,timers:false});
  try{
    const state=service.status();assert.equal(state.result.analysis.status,'data_unavailable');assert.equal(state.result.matched,null);assert.deepEqual(state.result.rejectionCounts,{});assert.equal(state.lastUsableResult.id,good.id);
    const t=await deskUI(desk,{marketScreen:service,now});assert.match(t.get('screenSummary').textContent,/尚未评估/);assert.equal(t.get('screenRejected').disabled,true);await t.click('screenLastGood');assert.match(t.get('screenSummary').textContent,/可配置 30只/);assert.match(t.get('screenStatus').textContent,/最近有效结果/);assert.equal(t.get('screenUse').disabled,false);assert.equal(desk.accounts().accounts.length,0);
  }finally{service.dispose();desk.dispose();}
}));
test('unadjusted substitution, strategy substitution, unknown fields and unbounded sizes are refused',()=>{
  const base={strategy_id:'kline_assisted_confirmation',price_basis:'original_adjusted',top_n:30,request_id:'validate'};
  for(const changes of [{price_basis:'unadjusted_research'},{strategy_id:'other'},{top_n:51},{as_of:'2026-02-30'},{path:'outside'},{request_id:'../../x'}])assert.throws(()=>validateMarketScreenQuery({...base,...changes}));
});
test('worker result survives restart, preserves source admission, creates a paused bound configuration and detects tampering',()=>fixture(async({root,query,day,now})=>{
  const service=createPaperMarketScreen({projectRoot:root,now});let restarted,desk;
  try{
    assert.equal(service.status().result,null);service.start(query);
    for(let i=0;i<500&&service.status().running;i++)await new Promise(resolve=>setTimeout(resolve,10));
    const completed=service.status();assert.equal(completed.state,'ready');assert.equal(completed.running,false);assert.ok(completed.result.selected.length>0);assert.equal(service.start(query).result.id,completed.result.id);
    assert.equal(service.setupSignal(completed.result.id).action,'RECORD_ONLY');assert.equal(service.status().coverage.admissionAllowed,false);
    restarted=createPaperMarketScreen({projectRoot:root,now,admissionProvider:()=>true});assert.equal(restarted.status().running,false);const signal=restarted.setupSignal(completed.result.id);assert.equal(signal.action,'TARGET_PORTFOLIO');assert.equal(signal.provenance.source_date,day);assert.equal(signal.signal_date,completed.result.nextSession);
    desk=createPaperDesk({projectRoot:root,now,timers:false});const setup=createPaperAccountSetup({desk,now,screenProvider:id=>restarted.setupSignal(id)}),draft=setup.preview({screen_id:completed.result.id,mode:'external'}),created=setup.create({preview_id:draft.previewId,request_id:'screen-account'});
    assert.equal(draft.sourceKind,'market-screen');assert.equal(created.accountSetup.screenId,completed.result.id);assert.equal(created.accountSetup.selectionDate,day);assert.equal(created.tradingEnabled,false);assert.equal(created.positions.every(row=>row.qty===0),true);
    const t=await deskUI(desk,{accountSetup:setup,marketScreen:restarted,now});assert.match(t.get('screenSummary').textContent,/原策略成分 82只/);await t.click('screenUse');assert.match(t.get('setupSource').textContent,/市场筛选/);assert.equal(t.get('setupCreate').disabled,false);assert.equal(desk.accounts().accounts.length,1);
    const path=join(root,'outputs/live-market-data/paper-market-screen',completed.result.id+'.json'),corrupt=JSON.parse(readFileSync(path));corrupt.selected[0].target_weight=1;writeFileSync(path,JSON.stringify(corrupt));assert.throws(()=>restarted.setupSignal(completed.result.id),/SHA/);assert.throws(()=>restarted.details({result_id:'../../wrong'}),/编号/);
  }finally{service.dispose();restarted?.dispose();desk?.dispose();}
}));
