import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,writeFileSync,mkdirSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {createHash} from 'node:crypto';
import {LONG_SCHEMA,createLongStore,prepareLongConfig,auditLongData,openLongDataset} from '../backtest/long-data.mjs';
import {feesOnDate,historicalExecutionRule} from '../backtest/market-rules.mjs';
import {runLongBacktest} from '../backtest/long-engine.mjs';
import {createLongBacktestService} from '../backtest/long-service.mjs';
import {FIRST_STRATEGY_SPEC} from '../backtest/spec.mjs';

// 明确合成的规模与年度边界测试；不是交易所日历、真实全A行情或策略业绩。
function fixture(count=1){
  const calendar=[];for(let t=Date.parse('2022-06-01');t<=Date.parse('2025-12-31');t+=86400000){const d=new Date(t);if(d.getUTCDay()!==0&&d.getUTCDay()!==6)calendar.push(d.toISOString().slice(0,10));}
  const codes=Array.from({length:count},(_,i)=>String(600000+i));
  const stocks=Object.fromEntries(codes.map(code=>[code,{name:'合成测试',security:'sh.'+code,exchange:'sh',ipoDate:'2000-01-01',outDate:null,adjustments:[],dividends:[]}]));
  const values={volume_price_confirmation:.8,trend_alignment:.8,technical_composite:.8,kline_event_score:1,crowding_risk:.1,volume_price_divergence_risk:.1,trend_extension_risk:.1};
  const meta={schema:'mquant-long-snapshot.v1',strategyId:FIRST_STRATEGY_SPEC.id,variant:FIRST_STRATEGY_SPEC.variant,
    universe:{id:'all_a',membership:'point_in_time'},minListedTradingDays:126,
    formula:{formulaSha256:'f'.repeat(64),factorWeights:FIRST_STRATEGY_SPEC.factorWeights},
    calendarYears:Object.fromEntries([2023,2024,2025].map(y=>[y,{verified:true,source:'synthetic-test-only',sessions:calendar.filter(d=>d.startsWith(String(y))).length}])),
    evidence:Object.fromEntries(['historicalMembership','delistedCoverage','symbolHistory','corporateActions','tradingStatus','dailyPriceLimits','factorWarmup','benchmark'].map(k=>[k,{verified:true,source:'synthetic-test-only'}]))};
  const cache=new Map();
  function loadDay(date){if(cache.has(date))return cache.get(date);
    const data={bars:Object.fromEntries(codes.map(code=>[code,{code,date,open:10,high:10,low:10,close:10,preclose:10,volume:1e9,amount:1e10,
      adjustflag:'3',tradestatus:'1',isST:'0',listedSessions:1000,limitUp:11,limitDown:9,ruleEvidence:'synthetic-test-only',ruleAvailableAt:date+'T09:00:00+08:00'}])),
      members:codes.map(code=>({code,available_at:date+'T15:00:00+08:00',source:'synthetic-test-only'})),
      factors:codes.map(code=>({code,values:{...values},availableAt:date+'T18:30:00+08:00'}))};
    cache.set(date,data);while(cache.size>3)cache.delete(cache.keys().next().value);return data;}
  const bars=Object.fromEntries(codes.map(c=>[c,new Proxy({}, {get:(_,d)=>loadDay(d).bars[c]})]));
  return {meta,calendar,stocks,loadDay,bars,benchmark:Object.fromEntries(calendar.map(d=>[d,100])),cacheSize:()=>cache.size};
}
test('年度默认全A连续2023—2025，不继承两周窗口，明确126日预热',()=>{
  const c=prepareLongConfig().config;assert.equal(c.universe.id,'all_a');assert.equal(c.period.start,'2023-01-01');assert.equal(c.period.end,'2025-12-31');assert.equal(c.universe.minListedTradingDays,126);
  assert.equal(prepareLongConfig({period:{start:'2023-02-01',end:'2024-05-17'}}).config.period.end,'2024-05-17');
  for(const input of [{period:{start:'2022-12-31'}},{period:{end:'2026-12-31'}},{universe:{minListedTradingDays:60}},{strategy:{id:'unregistered_strategy'}}])assert.throws(()=>prepareLongConfig(input));
  assert.equal(prepareLongConfig({strategy:{id:'kline_assisted_confirmation'}}).config.strategy.id,'kline_assisted_confirmation');
});

test('原项目日期框可指定三年内任意日区间，跨年和单日均按实际交易日执行',async()=>{
  for(const period of [
    {start:'2023-03-13',end:'2023-04-07'},
    {start:'2023-07-15',end:'2024-02-09'},
    {start:'2025-10-11',end:'2025-12-11'},
    {start:'2024-06-18',end:'2024-06-18'},
  ]){
    const store=fixture(),expected=store.calendar.filter(date=>date>=period.start&&date<=period.end);
    const report=await runLongBacktest(store,{period},{runId:'partial-window-test-only',snapshotId:'synthetic-only'});
    assert.equal(report.observations,expected.length);assert.equal(report.actualRange.start,expected[0]);assert.equal(report.actualRange.end,expected.at(-1));
    assert.deepEqual(report.config.period,{...period,endPolicy:'explicit'});
    assert.equal(report.yearly.reduce((n,row)=>n+row.observations,0),expected.length);assert.equal(report.checks.dailyPnlBalance,true);
  }
});

test('年度K线按自己的公式重算，核心因子缺失不拦截；保留沪深300历史截面与原账户检查',async()=>{
  const store=fixture(300),original=store.loadDay,codes=Object.keys(store.stocks),indices=new Map(store.calendar.map((day,index)=>[day,index]));
  store.meta.universe.id='csi300';store.meta.formula={};delete store.meta.evidence.factorWarmup;
  const barFor=(code,date)=>{const i=indices.get(date),close=10+i*.01,open=close-.02,preclose=close-.01;return {code,date,open,high:close+.01,low:open-.01,close,preclose,volume:1e9,amount:close*1e9,adjustflag:'3',tradestatus:'1',isST:'0',listedSessions:1000,limitUp:preclose*1.1,limitDown:preclose*.9,ruleEvidence:'synthetic-test-only',ruleAvailableAt:date+'T09:00:00+08:00'};};
  store.loadDay=date=>({...original(date),bars:Object.fromEntries(codes.map(code=>[code,barFor(code,date)])),factors:[]});
  store.bars=Object.fromEntries(codes.map(code=>[code,new Proxy({}, {get:(_target,date)=>barFor(code,date)})]));
  store.loadHistoryWindow=(code,date,count)=>store.calendar.filter(day=>day<=date).slice(-count).reverse().map(day=>barFor(code,day));
  const config={strategy:{id:'kline_assisted_confirmation'},universe:{id:'csi300',minListedTradingDays:60},period:{start:'2023-12-25',end:'2024-01-05'}};
  const report=await runLongBacktest(store,config,{runId:'synthetic-annual-kline',snapshotId:'synthetic-test-only'});
  assert.equal(report.strategy.id,'kline_assisted_confirmation');assert.equal(report.config.universe.id,'csi300');assert.ok(report.fills.length>0);
  assert.equal(report.yearly.length,2);assert.equal(report.provenance.strategyAdapter.id,'kline_assisted_confirmation');
  assert.equal(report.checks.cashLedger,true);assert.equal(report.checks.dailyPnlBalance,true);assert.equal(report.dataAudit.factorRows,0);
  const originalWarmup=store.loadHistoryWindow;
  store.loadHistoryWindow=(code,date,count)=>originalWarmup(code,date,count).map(bar=>bar.date<config.period.start?{...bar,isST:null}:bar);
  const warmupReport=await runLongBacktest(store,config,{runId:'synthetic-annual-kline',snapshotId:'synthetic-test-only'});
  assert.deepEqual(warmupReport.fills,report.fills);
  store.loadHistoryWindow=originalWarmup;
  const originalHistory=store.loadHistoryWindow;store.loadHistoryWindow=(code,date,count)=>originalHistory(code,date,count).slice(1);
  await assert.rejects(runLongBacktest(store,config,{runId:'synthetic-missing-history',snapshotId:'synthetic-test-only'}),error=>error.code==='KLINE_HISTORY_REQUIRED');
});

test('全A行情不冒充K线策略所需的沪深300逐日历史成分',async()=>{
  await assert.rejects(runLongBacktest(fixture(),{strategy:{id:'kline_assisted_confirmation'},universe:{id:'csi300',minListedTradingDays:60}},{snapshotId:'synthetic-only'}),error=>error.code==='HISTORICAL_UNIVERSE_REQUIRED');
});
test('印花税按2023-08-28生效日变化，过户费与佣金假设独立',()=>{
  assert.equal(feesOnDate('2023-08-25').stampDutySellRate,.001);assert.equal(feesOnDate('2023-08-28').stampDutySellRate,.0005);
  assert.equal(feesOnDate('2025-12-31').transferRate,.00001);assert.throws(()=>feesOnDate('2022-12-30'));
});
test('北交所历史交易单位及明确价格限制，ST主板按当日证据执行',()=>{
  const b={isST:'0',limitUp:13,limitDown:7,ruleEvidence:'test',ruleAvailableAt:'2023-01-03T09:00:00+08:00'};
  assert.equal(historicalExecutionRule('830001','2023-01-03',b,{exchange:'bj'}).step,1);
  assert.equal(historicalExecutionRule('600000','2023-01-03',{...b,isST:'1'},{exchange:'sh'}).limit,.05);
  const cdr=historicalExecutionRule('689009','2023-01-03',b,{exchange:'sh'});
  assert.equal(cdr.minimum,200);assert.equal(cdr.step,1);assert.equal(cdr.limit,.2);
  assert.throws(()=>historicalExecutionRule('600000','2023-01-03',{isST:'0'},{exchange:'sh'}),/缺少当日/);
});
test('任何关键年度证据缺失、股票池或权重不符必须阻断',()=>{
  for(const change of [s=>delete s.meta.evidence.symbolHistory,s=>s.meta.universe.id='csi300',s=>s.meta.formula.factorWeights={},s=>s.meta.calendarYears[2024].sessions--]){
    const s=fixture();change(s);assert.throws(()=>auditLongData(s,prepareLongConfig().config));
  }
});
test('缺失当日成员行情、因子、状态或未来可见时间不会静默缩池',()=>{
  for(const mutate of [d=>delete d.bars['600000'],d=>d.factors.pop(),d=>d.bars['600000'].isST=null,d=>d.members[0].available_at='2026-01-01',d=>d.factors[0].availableAt='2026-01-01',d=>d.members[0].available_at='2023-01-02T15:00:00Z',d=>d.factors[0].availableAt='invalid-time']){
    const s=fixture(),original=s.loadDay;s.loadDay=date=>{const d=original(date);if(date==='2023-01-02')mutate(d);return d;};assert.throws(()=>auditLongData(s,prepareLongConfig().config));
  }
});

test('停牌日待成交委托直接延期，不要求停牌估值行提供成交限价；交易日仍严格核验',async()=>{
  function halted(tradeStatus){
    const s=fixture(),original=s.loadDay;
    s.loadDay=date=>{
      const d=original(date);
      if(date==='2023-01-03'){
        const bar=d.bars['600000'];bar.tradestatus=tradeStatus;
        if(tradeStatus==='0')Object.assign(bar,{volume:0,amount:0});
        for(const key of ['limitUp','limitDown','ruleEvidence','ruleAvailableAt'])delete bar[key];
      }
      return d;
    };
    s.bars={'600000':new Proxy({}, {get:(_,date)=>typeof date==='string'?s.loadDay(date).bars['600000']:undefined})};
    return s;
  }
  const config={portfolio:{selectionCount:1,maxHoldings:1,maxSingleWeight:1}};
  const r=await runLongBacktest(halted('0'),config,{runId:'synthetic-halt-only',snapshotId:'synthetic-test-only'});
  assert.equal(r.status,'succeeded');assert.equal(r.fills[0].date,'2023-01-04');
  assert.ok(!r.fills.some(f=>f.date==='2023-01-03'));
  assert.ok(r.events.some(e=>e.date==='2023-01-03'&&e.type==='unfilled'&&/停牌/.test(e.message)));
  assert.equal(r.checks.dailyPnlBalance,true);
  await assert.rejects(runLongBacktest(halted('1'),config,{snapshotId:'synthetic-test-only'}),/缺少当日涨跌停/);
});
test('5001只合成证券连续三年，年度边界不重置账户或调仓日序号',async()=>{
  const store=fixture(5001),config={portfolio:{rebalanceEveryTradingDays:252}};
  const r=await runLongBacktest(store,config,{runId:'synthetic-scale-test-only',snapshotId:'synthetic-test-only'});
  assert.equal(r.status,'succeeded');assert.equal(r.dataAudit.symbols,5001);assert.equal(r.yearly.length,3);
  assert.deepEqual(r.yearly.map(y=>y.period),['2023','2024','2025']);assert.equal(r.observations,r.yearly.reduce((n,y)=>n+y.observations,0));
  assert.equal(r.daily[0].date,'2023-01-02');assert.equal(r.daily.at(-1).date,'2025-12-31');assert.equal(r.signals.length,4);
  assert.equal(r.signals[1].date,r.daily[252].date);assert.ok(r.daily.find(d=>d.date==='2024-01-01').holdings.length>0);
  assert.ok(store.cacheSize()<=3);assert.equal(r.checks.dailyPnlBalance,true);assert.equal(r.provenance.continuousAcrossYears,true);
});

test('原公式无定义值必须逐日验证20日停牌原始证据，不减少历史成员或因子覆盖',()=>{
  function edge(withEvidence){
    const s=fixture(2),day='2023-01-02',end=s.calendar.indexOf(day),window=s.calendar.slice(end-19,end+1),original=s.loadDay;
    s.loadDay=date=>{
      const data=original(date);
      if(withEvidence&&window.includes(date))Object.assign(data.bars['600000'],{volume:0,amount:0,tradestatus:'0'});
      if(date===day){
        const row=data.factors[0];
        row.availability={reason:'zero_volume_20_sessions',undefinedFactors:['volume_price_confirmation','technical_composite','crowding_risk'],windowStart:window[0],windowEnd:day,sessions:20};
        for(const key of row.availability.undefinedFactors)row.values[key]=null;
      }
      return data;
    };
    s.loadHistoryWindow=(code,date,count)=>s.calendar.filter(d=>d<=date).slice(-count).reverse().map(d=>s.loadDay(d).bars[code]);
    return s;
  }
  const data=auditLongData(edge(true),prepareLongConfig().config);
  assert.equal(data.audit.originalUndefinedRows,1);assert.equal(data.audit.symbols,2);assert.equal(data.universes['2023-01-02'].length,2);
  assert.throws(()=>auditLongData(edge(false),prepareLongConfig().config),/连续20日零成交停牌证据/);
});

test('SQLite保留有原因的原公式null且兼容既有数值因子格式',()=>{
  const db=new DatabaseSync(':memory:');db.exec(LONG_SCHEMA);
  db.prepare('INSERT INTO meta VALUES (?,?)').run('schema',JSON.stringify('mquant-long-snapshot.v1'));
  const payload={schema:'mquant-factor-values.v2',values:{volume_price_confirmation:null,trend_alignment:.7},availability:{reason:'zero_volume_20_sessions'}};
  db.prepare('INSERT INTO factors VALUES (?,?,?,?)').run('2023-01-03','600000',JSON.stringify(payload),'2023-01-03T18:30:00+08:00');
  const row=createLongStore(db).loadDay('2023-01-03').factors[0];
  assert.equal(row.values.volume_price_confirmation,null);assert.equal(row.values.trend_alignment,.7);assert.equal(row.availability.reason,'zero_volume_20_sessions');db.close();
});
test('SQLite按日加载且最多缓存三天，主键与哈希篡改校验有效',()=>{
  const root=mkdtempSync(join(tmpdir(),'mquant-long-db-')),folder=join(root,'building');mkdirSync(folder);
  const file=join(folder,'data.sqlite'),db=new DatabaseSync(file);db.exec(LONG_SCHEMA);
  db.prepare('INSERT INTO meta VALUES (?,?)').run('schema',JSON.stringify('mquant-long-snapshot.v1'));
  for(const d of ['2023-01-02','2023-01-03','2023-01-04','2023-01-05'])db.prepare('INSERT INTO calendar VALUES (?)').run(d);
  const s=createLongStore(db);for(const d of s.calendar)s.loadDay(d);assert.equal(s.cacheSize(),3);db.close();
  const sha=createHash('sha256').update(readFileSync(file)).digest('hex'),snap=join(root,'outputs/long-backtest/snapshots',sha);mkdirSync(snap,{recursive:true});writeFileSync(join(snap,'data.sqlite'),readFileSync(file));
  writeFileSync(join(root,'outputs/long-backtest/latest-snapshot.json'),JSON.stringify({snapshotId:sha,sha256:sha,file:'data.sqlite'}));
  const opened=openLongDataset(root);opened.close();writeFileSync(join(snap,'data.sqlite'),'tampered');assert.throws(()=>openLongDataset(root),/SHA-256/);
});
test('没有真实年度快照时不创建收益或把库存当作成功结果',()=>{
  const root=mkdtempSync(join(tmpdir(),'mquant-long-service-')),service=createLongBacktestService({projectRoot:root});
  assert.equal(service.spec().canSubmit,false);assert.throws(()=>service.create({}),/全A年度数据未就绪/);assert.equal(service.list().length,0);
});
test('只有快照清单但未部署SQLite时明确禁用，不创建运行任务',()=>{
  const root=mkdtempSync(join(tmpdir(),'mquant-long-manifest-')),dir=join(root,'outputs/long-backtest');mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'latest-snapshot.json'),JSON.stringify({snapshotId:'a'.repeat(64),sha256:'a'.repeat(64),file:'data.sqlite'}));
  let workers=0;
  const service=createLongBacktestService({projectRoot:root,workerFactory:()=>{workers++;throw Error('不应启动');}});
  const spec=service.spec();
  assert.equal(spec.canSubmit,false);assert.equal(spec.canRunBacktest,false);
  assert.equal(spec.submissionBlocker.code,'LONG_SNAPSHOT_FILE_MISSING');assert.match(spec.submissionBlocker.message,/清单已更新.*数据库/);
  assert.throws(()=>service.create({}),error=>error.code==='LONG_SNAPSHOT_FILE_MISSING');
  assert.throws(()=>openLongDataset(root),error=>error.code==='LONG_SNAPSHOT_FILE_MISSING');
  assert.equal(workers,0);assert.equal(service.list().length,0);
});

test('年度后台任务可取消，失败和取消均不发布结果',async()=>{
  const root=mkdtempSync(join(tmpdir(),'mquant-long-jobs-')),dir=join(root,'outputs/long-backtest');mkdirSync(dir,{recursive:true});
  const file=join(root,'test.sqlite'),db=new DatabaseSync(file);db.exec(LONG_SCHEMA);db.close();
  const sha=createHash('sha256').update(readFileSync(file)).digest('hex'),snap=join(dir,'snapshots',sha);mkdirSync(snap,{recursive:true});
  writeFileSync(join(snap,'data.sqlite'),readFileSync(file));
  writeFileSync(join(dir,'latest-snapshot.json'),JSON.stringify({snapshotId:sha,sha256:sha,file:'data.sqlite'}));
  const fake=new EventEmitter();fake.terminate=async()=>0;
  const service=createLongBacktestService({projectRoot:root,workerFactory:()=>fake}),j=service.create({});
  assert.throws(()=>service.create({}),/已有年度任务/);await service.cancel(j.runId);assert.equal(service.get(j.runId).status,'cancelled');assert.throws(()=>service.result(j.runId),/尚未成功/);
});
test('完整三年SQLite快照由真实工作进程执行并归档年度报告，合成样例仅在临时目录',async()=>{
  const root=mkdtempSync(join(tmpdir(),'mquant-long-worker-')),folder=join(root,'building');mkdirSync(folder);
  const file=join(folder,'data.sqlite'),db=new DatabaseSync(file),s=fixture(2);db.exec(LONG_SCHEMA);
  const insertMeta=db.prepare('INSERT INTO meta VALUES (?,?)');for(const [k,v] of Object.entries(s.meta))insertMeta.run(k,JSON.stringify(v));
  const insertCalendar=db.prepare('INSERT INTO calendar VALUES (?)'),insertBar=db.prepare('INSERT INTO bars VALUES (?,?,?)'),
    insertMember=db.prepare('INSERT INTO memberships VALUES (?,?,?,?)'),insertFactor=db.prepare('INSERT INTO factors VALUES (?,?,?,?)'),insertBenchmark=db.prepare('INSERT INTO benchmark VALUES (?,?)');
  for(const [code,stock] of Object.entries(s.stocks))db.prepare('INSERT INTO securities VALUES (?,?,?,?,?,?)').run(code,stock.name,stock.exchange,stock.ipoDate,null,'synthetic-test-only');
  db.exec('BEGIN');for(const date of s.calendar){
    insertCalendar.run(date);insertBenchmark.run(date,100);const data=s.loadDay(date);
    for(const [code,bar] of Object.entries(data.bars))insertBar.run(date,code,JSON.stringify(bar));
    for(const r of data.members)insertMember.run(date,r.code,r.available_at,r.source);
    for(const r of data.factors)insertFactor.run(date,r.code,JSON.stringify(r.values),r.availableAt);
  }db.exec('COMMIT');db.close();
  const sha=createHash('sha256').update(readFileSync(file)).digest('hex'),dir=join(root,'outputs/long-backtest'),snap=join(dir,'snapshots',sha);mkdirSync(snap,{recursive:true});writeFileSync(join(snap,'data.sqlite'),readFileSync(file));
  writeFileSync(join(dir,'latest-snapshot.json'),JSON.stringify({snapshotId:sha,sha256:sha,file:'data.sqlite'}));
  const service=createLongBacktestService({projectRoot:root}),job=service.create({});let state;
  const deadline=Date.now()+20000;do{await new Promise(r=>setTimeout(r,50));state=service.get(job.runId);}while(state.status==='running'&&Date.now()<deadline);
  assert.equal(state.status,'succeeded',state.error);const r=service.result(job.runId);
  assert.equal(state.progress.phase,'completed');
  const view=service.summary(job.runId);assert.deepEqual(view.metrics,r.metrics);assert.deepEqual(view.series,r.series);
  assert.equal(view.counts.fills,r.fills.length);assert.ok(readFileSync(join(dir,'runs',job.runId,'summary.json'),'utf8').length>0);
  assert.equal(r.yearly.length,3);assert.equal(r.checks.dailyPnlBalance,true);assert.equal(r.provenance.codeHashes['long-engine.mjs'].length,64);
  assert.match(readFileSync(join(dir,'runs',job.runId,'REPORT.md'),'utf8'),/年度边界不清仓/);
  assert.ok(readFileSync(join(dir,'runs',job.runId,'yearly.csv'),'utf8').includes('2025'));
});
