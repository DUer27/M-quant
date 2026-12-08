import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,copyFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {createServer} from 'node:http';
import {readCoreSnapshot,prepareCoreConfig,validateCoreData} from '../backtest/core-data.mjs';
import {runCoreBacktest} from '../backtest/core-engine.mjs';
import {buildPaperInput} from '../backtest/paper-input-builder.mjs';
import {createPaperInputService,loadPaperInput} from '../backtest/paper-input-service.mjs';
import {validatePaperInputContract,PAPER_INPUT_SOURCE} from '../backtest/paper-input-contract.mjs';
import {createStrategyBacktestService} from '../backtest/service.mjs';
import {createPaperBacktest} from '../paper-backtest.mjs';

// All input files are private copies/synthetic test publications; no production jobs or accounts are written.
const project=resolve(process.env.MQUANT_TEST_DATA_ROOT||resolve(import.meta.dirname,'../../..'));
const root=mkdtempSync(join(tmpdir(),'mquant-paper-input-'));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const read=file=>JSON.parse(readFileSync(file,'utf8'));
const write=(file,value)=>{mkdirSync(dirname(file),{recursive:true});writeFileSync(file,JSON.stringify(value));};
const runtime=join(root,'outputs/live-market-data'),publicationFile=join(runtime,'paper-market/daily-records.json');
let original,service,frozen,server,api,headers;
async function until(readValue,done){const deadline=Date.now()+90000;let value;do{await new Promise(r=>setTimeout(r,40));value=readValue();}while(!done(value)&&Date.now()<deadline);assert.ok(done(value),JSON.stringify(value));return value;}

before(async()=>{
  original=readCoreSnapshot(project);
  const seed=join(root,'outputs/core-backtest/snapshots',original.manifest.snapshotId,'data.json');mkdirSync(dirname(seed),{recursive:true});
  copyFileSync(join(project,'outputs/core-backtest/snapshots',original.manifest.snapshotId,'data.json'),seed);
  write(join(root,'outputs/core-backtest/latest-snapshot.json'),original.manifest);
  const script=join(root,'outputs/core-backtest/preparation/formula/original-script.py');mkdirSync(dirname(script),{recursive:true});
  copyFileSync(join(project,'outputs/core-backtest/preparation/formula/original-script.py'),script);
  const publication={schema:'mquant.paper-daily-records.v1',last_run:'test-publication',target:'2026-11-27',last_codes:[],codes:{}};
  for(const [code,stock]of Object.entries(original.snapshot.stocks)){
    const rows=stock.bars.filter(b=>b.tradestatus==='1').map(b=>({d:b.date,o:+b.open,h:+b.high,l:+b.low,c:+b.close,volume_shares:+b.volume,amount:+b.amount,source:'synthetic.audited-trading-row'}));
    const saved={schema:'mquant.unified-history.v1',provider:'mquant.unified.daily.raw',code,adjust:'none',volume_unit:'shares',amount_unit:'yuan',target_start:rows[0].d,as_of:rows.at(-1).d,count:rows.length,rows};
    const file=join(runtime,'unified-history',code+'.json');write(file,saved);
    publication.codes[code]={code,run_id:'test-publication',checked_through:'2026-11-27',data_date:rows.at(-1).d,rows:rows.length,fingerprint:{base:sha(readFileSync(file)),overlay:null}};publication.last_codes.push(code);
  }
  write(publicationFile,publication);
  service=createPaperInputService({projectRoot:root,python:process.env.PYTHON||'python'});
  assert.equal(service.status().canPrepare,true);
  assert.equal(service.prepare().state,'running');
  const status=await until(()=>service.status(),v=>v.preparation.state!=='running');assert.equal(status.preparation.state,'ready',status.preparation.error);
  frozen=service.resolve(status.latest.snapshotId);
  const handler=createStrategyBacktestService({projectRoot:root,python:process.env.PYTHON||'python',getLiveStrategies:()=>[],getDefinitions:()=>[],sendJson:(res,v,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(v));},readJsonBody:async req=>{let body='';for await(const part of req)body+=part;return JSON.parse(body||'{}');}});
  server=createServer((req,res)=>handler(req,res,new URL(req.url,'http://localhost').pathname));await new Promise(r=>server.listen(0,'127.0.0.1',r));
  api=async(route,body,extra={})=>{const response=await fetch('http://127.0.0.1:'+server.address().port+'/strategy-backtest-api/'+route,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json',...extra},body:JSON.stringify(body)});return {status:response.status,data:await response.json()};};
  headers={'X-Backtest-Data-Source':'paper-daily','X-Backtest-Paper-Snapshot':frozen.manifest.snapshotId};
});
after(async()=>{if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}rmSync(root,{recursive:true,force:true,maxRetries:3});});

test('后台准备使用300只真实审计结构，交易日来自模拟盘，停牌明确单列，原公式离线重算',()=>{
  const {snapshot,manifest}=frozen;assert.equal(snapshot.source,PAPER_INPUT_SOURCE);assert.equal(manifest.stocks,300);assert.equal(manifest.sessions,20);
  assert.equal(snapshot.paperInput.counts.paperRows,89832);assert.equal(snapshot.paperInput.counts.suspensionRows,107);
  assert.equal(snapshot.paperInput.factorRebuild.recomputed,true);assert.equal(snapshot.formula.formulaSha256,original.snapshot.formula.formulaSha256);
  assert.deepEqual(snapshot.factors,original.snapshot.factors);assert.equal(validateCoreData(snapshot,prepareCoreConfig().config).audit.inputDataSource,'paper-daily');
  assert.ok(Object.values(snapshot.stocks).every(s=>s.bars.every(b=>b.marketSource===(b.tradestatus==='1'?'paper_daily':'audited_suspension'))));
  assert.equal(readCoreSnapshot(root).manifest.snapshotId,original.manifest.snapshotId);
});

test('篡改行情、来源、公式或行数被契约拒绝',()=>{
  for(const mutation of [s=>s.stocks['600000'].bars[0].close=1,s=>s.stocks['600000'].bars[0].marketSource='fallback',s=>s.paperInput.factorRebuild.recomputed=false,s=>s.paperInput.factorRebuild.scriptSha256='0'.repeat(64),s=>s.paperInput.counts.paperRows--]){
    const changed=structuredClone(frozen.snapshot);mutation(changed);assert.throws(()=>validatePaperInputContract(changed));
  }
});

test('缺少交易日、错单位、假停牌、发布回执行数或SHA错误均阻断，不移除股票或替换行情',async()=>{
  const code=Object.keys(original.snapshot.stocks).sort()[0],file=join(runtime,'unified-history',code+'.json'),saved=readFileSync(file),receipt=readFileSync(publicationFile);
  const changes=[s=>{s.rows.splice(s.rows.findIndex(b=>b.d==='2026-11-02'),1);s.count--;},s=>{s.volume_unit='lots';},s=>{s.rows[0].c+=10;},s=>{s.rows[0].volume_shares*=100;}];
  for(const change of changes){try{const s=JSON.parse(saved);change(s);write(file,s);const p=JSON.parse(receipt);p.codes[code].fingerprint.base=sha(readFileSync(file));p.codes[code].rows=s.rows.length;write(publicationFile,p);await assert.rejects(buildPaperInput({projectRoot:root,python:process.env.PYTHON||'python'}));}finally{writeFileSync(file,saved);writeFileSync(publicationFile,receipt);}}
  const [suspendedCode,stock]=Object.entries(original.snapshot.stocks).find(([,s])=>s.bars.some(b=>b.tradestatus==='0')),suspension=stock.bars.find(b=>b.tradestatus==='0');
  const suspensionFile=join(runtime,'unified-history',suspendedCode+'.json'),suspensionBytes=readFileSync(suspensionFile);
  try{const s=JSON.parse(suspensionBytes);s.rows.push({d:suspension.date,o:+suspension.open,h:+suspension.high,l:+suspension.low,c:+suspension.close,volume_shares:100,amount:1000});s.rows.sort((a,b)=>a.d.localeCompare(b.d));s.count++;write(suspensionFile,s);const p=JSON.parse(receipt);p.codes[suspendedCode].fingerprint.base=sha(readFileSync(suspensionFile));p.codes[suspendedCode].rows=s.rows.length;write(publicationFile,p);await assert.rejects(buildPaperInput({projectRoot:root}),/停牌状态冲突/);}finally{writeFileSync(suspensionFile,suspensionBytes);writeFileSync(publicationFile,receipt);}
  for(const change of [p=>p.codes[code].rows--,p=>p.codes[code].data_date='2020-01-01',p=>p.codes[code].fingerprint.base='0'.repeat(64)]){try{const p=JSON.parse(receipt);change(p);write(publicationFile,p);await assert.rejects(buildPaperInput({projectRoot:root}));}finally{writeFileSync(publicationFile,receipt);}}
  assert.equal(service.status().latest.snapshotId,frozen.manifest.snapshotId);
});

test('缺少实际审计数据/原脚本不能准备；缺少冻结数据可以重建，已有结果不回退来源',()=>{
  const script=join(root,'outputs/core-backtest/preparation/formula/original-script.py'),bytes=readFileSync(script);try{rmSync(script);assert.equal(service.status().canPrepare,false);assert.match(service.status().reason,/脚本缺失/);}finally{writeFileSync(script,bytes);}
  const manifest=frozen.manifest,missingRoot=join(root,'missing-input');write(join(missingRoot,'latest-snapshot.json'),manifest);write(join(missingRoot,'snapshots',manifest.snapshotId,'manifest.json'),manifest);
  const missing=createPaperInputService({projectRoot:root,storageRoot:missingRoot});assert.equal(missing.status().latest,null);assert.equal(missing.status().snapshots.length,0);assert.equal(missing.status().canPrepare,true);assert.throws(()=>missing.resolve(manifest.snapshotId),/缺失/);
  assert.throws(()=>service.resolve('../escape'),/ID/);
});

test('准备失败或重启保留已有冻结输入；不接受客户端行情或路径',()=>{
  const worker=new EventEmitter(),isolated=join(root,'prepare-interrupted');write(join(isolated,'latest-snapshot.json'),frozen.manifest);
  const controller=createPaperInputService({projectRoot:root,storageRoot:isolated,workerFactory:()=>worker});assert.throws(()=>controller.prepare({projectRoot:'elsewhere'}),/不接受/);
  const job=controller.prepare();assert.equal(controller.prepare().jobId,job.jobId);assert.equal(createPaperInputService({projectRoot:root,storageRoot:isolated}).status().preparation.state,'interrupted');
  worker.emit('message',{type:'failure',message:'explicit test failure'});assert.equal(controller.status().preparation.state,'failed');assert.equal(read(join(isolated,'latest-snapshot.json')).snapshotId,frozen.manifest.snapshotId);
  assert.equal(loadPaperInput(root,frozen.manifest.snapshotId).manifest.snapshotId,frozen.manifest.snapshotId);
});

test('模拟盘预检保持策略和窗口身份，未知策略、全A和越界被阻断',()=>{
  for(const id of ['core_volume_price_trend_v1','kline_assisted_confirmation'])assert.equal(service.preflight({strategyId:id,start:'2026-11-02',end:'2026-11-27',universeId:'csi300'},frozen.manifest.snapshotId).canRunBacktest,true);
  for(const patch of [{strategyId:'capital_follow_v0'},{universeId:'all_a'},{start:'2025-01-01'},{end:'2026-11-30'}])assert.equal(service.preflight({strategyId:'core_volume_price_trend_v1',start:'2026-11-02',end:'2026-11-27',universeId:'csi300',...patch},frozen.manifest.snapshotId).canRunBacktest,false);
});

test('两条策略以冻结模拟盘输入实际回测、保存数据库/摘要/导出，再独立回放20日逐日一致',async()=>{
  for(const strategyId of ['core_volume_price_trend_v1','kline_assisted_confirmation']){
    const config=prepareCoreConfig({strategy:{id:strategyId}}).config;
    const started=await api('runs',config,headers);assert.equal(started.status,202,JSON.stringify(started));assert.equal(started.data.dataSource,'paper-daily');
    let job;const deadline=Date.now()+60000;do{await new Promise(r=>setTimeout(r,50));job=(await api('runs/'+started.data.runId)).data;}while(job.status==='running'&&Date.now()<deadline);
    assert.equal(job.status,'succeeded',job.error);assert.equal(job.database.status,'saved');
    const report=(await api('runs/'+job.runId+'/result')).data,summary=(await api('runs/'+job.runId+'/summary')).data,exported=(await api('runs/'+job.runId+'/export')).data;
    assert.equal(report.provenance.inputDataSource,'paper-daily');assert.equal(summary.provenance.snapshotId,frozen.manifest.snapshotId);assert.deepEqual(exported.metrics,report.metrics);
    const database=(await api('database/runs/'+encodeURIComponent('core:'+job.runId))).data;assert.equal(database.provenance.inputDataSource,'paper-daily');assert.equal(database.snapshotId,frozen.manifest.snapshotId);
    const repeat=await runCoreBacktest(frozen.snapshot,config,{runId:job.runId,snapshotId:frozen.manifest.snapshotId});assert.deepEqual(repeat.fills,report.fills);assert.deepEqual(repeat.metrics,report.metrics);
    const paper=createPaperBacktest({projectRoot:root,storageRoot:join(root,'qa-accounts',strategyId)}),entry=paper.readiness().references.find(row=>row.runId===job.runId);assert.equal(entry.available,true);assert.equal(entry.dataSource,'paper-daily');
    const account=paper.begin({referenceRunId:job.runId,requestId:randomUUID()});let view=await until(()=>paper.view(account.id),v=>v.status!=='preparing');assert.equal(view.status,'ready',view.error);assert.equal(view.daily.length,1);assert.equal(paper.exportAccount(account.id).daily.length,1);
    const chart=paper.chart(account.id);assert.equal(chart.snapshotId,frozen.manifest.snapshotId);assert.match(chart.source,/模拟盘冻结日K/);assert.ok(chart.bars.every(b=>b.date<=view.currentDate));assert.equal(chart.bars.at(-1).close,Number(frozen.snapshot.stocks[chart.code].bars.find(b=>b.date===view.currentDate).close));
    for(let day=1;day<20;day++){view=paper.advance({id:account.id,expectedRevision:view.revision});assert.equal(view.comparison.mismatchedDays,0);}
    assert.equal(view.status,'completed');assert.equal(view.comparison.checkedDays,20);assert.equal(view.frame.account.equity,report.finalAccount.equity);
  }
});

test('HTTP拒绝无效来源和越界请求发生在协调器之前，不中断正在运行的任务',async()=>{
  const config=prepareCoreConfig().config,first=await api('runs',config,headers);assert.equal(first.status,202);
  for(const [input,source]of [[config,{'X-Backtest-Data-Source':'paper-daily'}],[config,{...headers,'X-Backtest-Paper-Snapshot':'0'.repeat(64)}],[{...config,universe:{...config.universe,id:'all_a'}},headers],[{...config,strategy:{id:'unknown'}},headers],[{...config,period:{start:'2026-11-07',end:'2026-11-27',endPolicy:'explicit'}},headers]]){
    const result=await api('runs',input,source);assert.ok(result.status>=400,JSON.stringify(result));const old=(await api('runs/'+first.data.runId)).data;assert.notEqual(old.status,'cancelled');
  }
  assert.equal((await api('annual/runs',config,headers)).status,400);assert.notEqual((await api('runs/'+first.data.runId)).data.status,'cancelled');
  assert.equal((await api('paper-inputs/prepare',{}, {Origin:'https://unrelated.invalid'})).status,403);
  await api('runs/'+first.data.runId+'/cancel',{});
});

test('已缓存输入的清单被修改后仍重新验证来源绑定',()=>{
  const file=join(dirname(frozen.file),'manifest.json'),bytes=readFileSync(file);try{const changed=JSON.parse(bytes);changed.inputBinding.counts.paperRows--;write(file,changed);assert.throws(()=>service.resolve(frozen.manifest.snapshotId),/身份/);}finally{writeFileSync(file,bytes);}
  assert.equal(existsSync(join(runtime,'paper-desk')),false);
});
