import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {createPaperBacktest} from './paper-backtest.mjs';
import {dailyStrategySpec} from './backtest/spec.mjs';
import {loadPaperInput} from './backtest/paper-input-service.mjs';
import {readCoreSnapshot} from './backtest/core-data.mjs';
import {canonicalJson} from './backtest/contracts.mjs';
import {createReceivedDataBrowser} from './paper-received-data.mjs';

const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HEX=/^[a-f0-9]{64}$/;
const KEY=/^(core|short|annual)-[a-f0-9-]{36}$/;
const engines={core:'core-backtest',short:'short-backtest',annual:'long-backtest'};
const sha=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const fail=(message,status=409)=>{throw Object.assign(Error(message),{status});};
const atomic=(file,value)=>{fs.mkdirSync(path.dirname(file),{recursive:true});const temp=file+'.'+crypto.randomUUID()+'.tmp';fs.writeFileSync(temp,JSON.stringify(value));fs.renameSync(temp,file);};
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

// The outbox belongs to backtests. Every published package and account belongs to paper trading.
// There are no symlinks, shared writable JSON objects, or input pointers back to the source project.
export function createPaperAutoSync({projectRoot,outboxRoot=path.join(projectRoot,'outputs/backtest-paper-sync'),paperRoot=path.join(projectRoot,'outputs/live-market-data/backtest-auto-sync'),replayFactory=createPaperBacktest,now=()=>new Date(),autoRecover=true,prepareTimeoutMs=300000,background=true}={}){
  const overlaps=(a,b)=>a===b||a.startsWith(b+path.sep)||b.startsWith(a+path.sep);
  const targets=[path.resolve(outboxRoot),path.resolve(paperRoot)];
  if(overlaps(...targets)||targets.some(target=>Object.values(engines).concat('paper-backtest-inputs').some(folder=>overlaps(target,path.resolve(projectRoot,'outputs',folder)))))fail('同步发送、模拟接收与原回测目录必须独立',400);
  fs.mkdirSync(outboxRoot,{recursive:true});
  const configFile=path.join(outboxRoot,'config.json'),jobsRoot=path.join(outboxRoot,'jobs'),packages=path.join(paperRoot,'packages');
  fs.mkdirSync(jobsRoot,{recursive:true});fs.mkdirSync(packages,{recursive:true});
  if(!fs.existsSync(configFile))atomic(configFile,{schema:'backtest-paper-sync-config.v1',enabled:true,enabledSince:now().toISOString()});
  let config=read(configFile),active=null,closed=false;const controllers=new Map(),verified=new Map();
  const jobFile=key=>{if(!KEY.test(key))fail('同步记录ID无效',400);return path.join(jobsRoot,key+'.json');};
  const entries=()=>(fs.existsSync(jobsRoot)?fs.readdirSync(jobsRoot):[]).filter(name=>KEY.test(name.slice(0,-5))&&name.endsWith('.json')).flatMap(name=>{try{return [read(path.join(jobsRoot,name))];}catch{return [];}}).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  const received=()=>(fs.existsSync(packages)?fs.readdirSync(packages):[]).filter(key=>KEY.test(key)).flatMap(key=>{try{const receipt=read(path.join(packages,key,'receipt.json'));return receipt.schema==='paper-auto-sync-receipt.v1'&&receipt.key===key?[receipt]:[];}catch{return [];}});
  function publicEntry(record){return Object.fromEntries(['key','engine','runId','strategyId','strategyName','state','createdAt','updatedAt','snapshotId','period','accountId','reportSha256','error','reason'].filter(key=>record[key]!==undefined).map(key=>[key,record[key]]));}
  const update=(record,patch)=>{const next={...record,...patch,updatedAt:now().toISOString()};atomic(jobFile(record.key),next);return next;};
  function acquire(){
    const file=path.join(outboxRoot,'transfer.lock'),token=crypto.randomUUID();
    for(let n=0;n<2;n++)try{fs.writeFileSync(file,JSON.stringify({pid:process.pid,token}),{flag:'wx'});return ()=>{if(fs.existsSync(file)&&read(file).token===token)fs.unlinkSync(file);};}catch(error){
      if(error.code!=='EEXIST')throw error;const owner=read(file);if(!Number.isInteger(owner.pid)||owner.pid<=0)fail('同步锁身份无效，保留原文件等待核查');
      let alive=true;try{process.kill(owner.pid,0);}catch(e){if(e.code==='ESRCH')alive=false;}if(alive)return null;fs.unlinkSync(file);
    }
    return null;
  }
  function source(engine,runId){
    if(!Object.hasOwn(engines,engine)||!UUID.test(runId||''))fail('回测来源或任务ID无效',400);
    const directory=path.join(projectRoot,'outputs',engines[engine],'runs',runId),job=read(path.join(directory,'job.json')),bytes=fs.readFileSync(path.join(directory,'result.json')),report=JSON.parse(bytes);
    if(job.status!=='succeeded'||report.status!=='succeeded'||job.runId!==runId||report.runId!==runId)fail('只同步成功完成且身份一致的回测');
    if(job.configHash!==report.configHash||canonicalJson(job.config)!==canonicalJson(report.config))fail('回测配置身份不一致，停止同步');
    return {directory,job,report,bytes};
  }
  function enqueue(engine,job){
    const value=source(engine,job.runId),key=engine+'-'+job.runId,file=jobFile(key),reportSha256=sha(value.bytes);
    if(fs.existsSync(file)){const old=read(file);if(old.reportSha256!==reportSha256)fail('同一回测的结果内容已改变，不能覆盖原同步版本');return publicEntry(old);}
    const record={schema:'backtest-paper-sync-job.v1',key,engine,runId:job.runId,strategyId:value.job.strategyId,strategyName:value.report.strategy?.name||value.job.strategyId,snapshotId:value.job.snapshotId||null,configHash:value.job.configHash,period:value.job.config.period,reportSha256,state:config.enabled?'queued':'paused',createdAt:now().toISOString(),updatedAt:now().toISOString()};
    try{fs.writeFileSync(file,JSON.stringify(record),{flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;return publicEntry(read(file));}
    schedule();return publicEntry(record);
  }
  function verifyPackage(key){
    const directory=path.join(packages,key),receipt=read(path.join(directory,'receipt.json'));
    if(receipt.schema!=='paper-auto-sync-receipt.v1'||receipt.key!==key||!Array.isArray(receipt.files))fail('模拟盘同步包身份无效');
    const stamps=[];for(const item of receipt.files){if(typeof item.path!=='string'||item.path.includes('..')||path.isAbsolute(item.path))fail('模拟盘同步包路径无效');const file=path.join(directory,item.path),stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==item.bytes)fail('模拟盘同步副本缺失或大小变化');stamps.push(item.path+':'+stat.size+':'+stat.mtimeMs);}
    const stamp=stamps.join('|');if(verified.get(key)!==stamp){for(const item of receipt.files)if(sha(fs.readFileSync(path.join(directory,item.path)))!==item.sha256)fail('模拟盘同步副本SHA不符，不能回退回测源数据');verified.set(key,stamp);}
    return {directory,receipt};
  }
  function controller(key){
    const {directory,receipt}=verifyPackage(key);if(!receipt.accountId)fail('该同步报告尚未接通模拟执行器');
    if(!controllers.has(key))controllers.set(key,replayFactory({projectRoot:path.join(directory,'project'),storageRoot:path.join(directory,'accounts')}));return {service:controllers.get(key),receipt};
  }
  function byAccount(id){if(!UUID.test(id||''))fail('自动同步账户ID无效',400);const receipt=received().find(row=>row.accountId===id);if(!receipt)fail('未找到自动同步账户',404);return controller(receipt.key);}
  async function transfer(record){
    const destination=path.join(packages,record.key);
    if(fs.existsSync(destination)){const {receipt}=verifyPackage(record.key);if(receipt.reportSha256!==record.reportSha256)fail('已接收报告与发送记录不一致');update(record,{state:receipt.accountId?'synced':'reference_only',accountId:receipt.accountId||null,reason:receipt.reason||null,error:null});return;}
    const ref=source(record.engine,record.runId);if(sha(ref.bytes)!==record.reportSha256)fail('发送前回测结果SHA已变化');
    const building=path.join(paperRoot,'staging',record.key+'-'+crypto.randomUUID()),project=path.join(building,'project'),files=[];
    await fsp.mkdir(project,{recursive:true});record=update(record,{state:'copying',error:null});
    async function copy(from,relative){const bytes=await fsp.readFile(from),to=path.join(building,relative);await fsp.mkdir(path.dirname(to),{recursive:true});await fsp.writeFile(to,bytes,{flag:'wx'});if(sha(await fsp.readFile(to))!==sha(bytes))fail('同步副本校验失败');files.push({path:relative,bytes:bytes.length,sha256:sha(bytes)});}
    const runRelative='project/outputs/'+engines[record.engine]+'/runs/'+record.runId;
    await copy(path.join(ref.directory,'job.json'),runRelative+'/job.json');await copy(path.join(ref.directory,'result.json'),runRelative+'/result.json');
    let accountId=null,reason=null;
    const supported=record.engine==='core'&&!!dailyStrategySpec(ref.job.strategyId);
    if(supported){
      if(!HEX.test(ref.job.snapshotId||'')||ref.job.snapshotId!==ref.report.provenance?.snapshotId)fail('回测快照身份不一致');
      const paper=ref.job.dataSource==='paper-daily';
      if(paper){loadPaperInput(projectRoot,ref.job.snapshotId);for(const name of ['data.json','manifest.json'])await copy(path.join(projectRoot,'outputs/paper-backtest-inputs/snapshots',ref.job.snapshotId,name),'project/outputs/paper-backtest-inputs/snapshots/'+ref.job.snapshotId+'/'+name);}
      else{
        const data=path.join(projectRoot,'outputs/core-backtest/snapshots',ref.job.snapshotId,'data.json');if(sha(await fsp.readFile(data))!==ref.job.snapshotId)fail('原审计快照SHA不符');
        const manifestFile=path.join(projectRoot,'outputs/core-backtest/snapshots',ref.job.snapshotId,'manifest.json'),fallback=path.join(projectRoot,'outputs/core-backtest/latest-snapshot.json');const selected=fs.existsSync(manifestFile)?manifestFile:fallback;if(read(selected).snapshotId!==ref.job.snapshotId)fail('原审计快照清单缺失，不能改用最新版本');
        await copy(data,'project/outputs/core-backtest/snapshots/'+ref.job.snapshotId+'/data.json');await copy(selected,'project/outputs/core-backtest/latest-snapshot.json');readCoreSnapshot(project);
      }
      if(sha(await fsp.readFile(path.join(ref.directory,'result.json')))!==record.reportSha256)fail('复制期间回测结果变化');
      record=update(record,{state:'preparing'});const replay=replayFactory({projectRoot:project,storageRoot:path.join(building,'accounts')});const started=replay.begin({referenceRunId:record.runId,requestId:crypto.randomUUID()});accountId=started.id;
      const deadline=Date.now()+prepareTimeoutMs;let view=started;while(view.status==='preparing'&&Date.now()<deadline){await delay(100);view=replay.view(accountId);}
      if(!['ready','completed'].includes(view.status))fail(view.error||'模拟盘独立回放准备未完成');
      if(view.comparison?.mismatchedDays)fail('模拟盘独立执行与回测对账不一致');
      if(replayFactory===createPaperBacktest){const trace=read(path.join(building,'accounts',accountId,'trace.json'));if(!Array.isArray(trace.comparisons)||trace.comparisons.length!==view.totalDays||trace.comparisons.some(day=>!day.matched))fail('模拟盘完整区间对账未通过，不能发布自动同步账户');}
    }else reason='报告和配置已隔离同步；此策略尚未接通模拟执行器，未创建交易账户';
    const receipt={schema:'paper-auto-sync-receipt.v1',key:record.key,runId:record.runId,engine:record.engine,reportSha256:record.reportSha256,snapshotId:record.snapshotId,accountId,reason,files,createdAt:now().toISOString()};
    atomic(path.join(building,'receipt.json'),receipt);await fsp.rename(building,destination);verifyPackage(record.key);update(record,{state:accountId?'synced':'reference_only',accountId,reason,error:null});
  }
  function backgroundTransfer(record){
    return new Promise((resolve,reject)=>{
      const worker=new Worker(new URL('./paper-auto-sync-worker.mjs',import.meta.url),{execArgv:[],workerData:{projectRoot,outboxRoot,paperRoot,record,prepareTimeoutMs}});let settled=false;
      const finish=error=>{if(settled)return;settled=true;clearTimeout(timeout);error?reject(error):resolve();};
      const timeout=setTimeout(()=>worker.terminate().then(()=>finish(Error('自动同步工作线程超时，保留源回测与暂存副本'))),prepareTimeoutMs+90000);timeout.unref();
      worker.on('message',message=>{if(message.type==='done')finish();else if(message.type==='failure')finish(Error(message.message));});
      worker.on('error',finish);worker.on('exit',code=>{if(!settled)finish(Error('自动同步工作线程退出：'+code));});
    });
  }
  async function pump(){
    if(closed||active||!config.enabled)return;let release;try{release=acquire();}catch{return;}if(!release)return;
    const next=entries().reverse().find(row=>['queued','copying','preparing'].includes(row.state));if(!next){release();return;}
    active=next.key;try{if(background&&replayFactory===createPaperBacktest)await backgroundTransfer(next);else await transfer(next);}catch(error){try{update(next,{state:'failed',error:error.message});}catch{/* A removed source namespace must not crash the platform. */}}finally{active=null;release();schedule();}
  }
  function schedule(){if(!closed)setImmediate(pump).unref();}
  function recover(){
    if(closed||!config.enabled)return;
    for(const [engine,folder]of Object.entries(engines)){const base=path.join(projectRoot,'outputs',folder,'runs');if(!fs.existsSync(base))continue;for(const id of fs.readdirSync(base)){if(!UUID.test(id))continue;try{const job=read(path.join(base,id,'job.json'));if(job.status==='succeeded'&&(job.finishedAt||job.createdAt)>=config.enabledSince&&!fs.existsSync(jobFile(engine+'-'+id)))enqueue(engine,job);}catch{/* Incomplete or unsupported archives remain untouched. */}}}
    schedule();
  }
  function retry(input){if(!input||Object.keys(input).some(key=>key!=='key'))fail('重试只接受同步记录ID',400);const record=read(jobFile(input.key));if(['copying','preparing'].includes(record.state)&&active===record.key)return publicEntry(record);if(['synced','reference_only'].includes(record.state))return publicEntry(record);const next=update(record,{state:config.enabled?'queued':'paused',error:null});schedule();return publicEntry(next);}
  function setEnabled(input){if(!input||Object.keys(input).some(key=>key!=='enabled')||typeof input.enabled!=='boolean')fail('设置只接受enabled布尔值',400);config={...config,enabled:input.enabled};atomic(configFile,config);if(config.enabled){for(const row of entries())if(row.state==='paused')update(row,{state:'queued'});recover();}return status();}
  function status(){const rows=entries();return {enabled:config.enabled,enabledSince:config.enabledSince,activeKey:active,receivedCount:received().length,counts:rows.reduce((all,row)=>(all[row.state]=(all[row.state]||0)+1,all),{}),records:rows.slice(0,100).map(publicEntry),isolation:'回测发送记录与模拟盘接收副本分别保存；模拟执行不读取或改写回测源文件'};}
  function list(){return received().filter(row=>row.accountId).map(row=>{try{return {...controller(row.key).service.view(row.accountId),autoSynced:true,syncKey:row.key};}catch(error){return {id:row.accountId,referenceRunId:row.runId,status:'blocked',createdAt:row.createdAt,error:error.message};}}).map(({frame,daily,comparison,config,binding,...summary})=>summary).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));}
  function readiness(){const accounts=list();return {mode:'automatic_isolated_replay',core:{available:accounts.length>0,stocks:0,period:{start:'—',end:'—'},snapshotId:null,message:'暂无已准备好的自动同步账户'},annual:{available:false,message:'未适配策略仅接收独立报告，不创建交易账户'},references:[],accounts,activeAccountId:null,sync:status(),boundary:'成功回测自动同步独立副本；固定区间历史回放，不自动接续日更或执行未来交易日'};}
  const interval=autoRecover?setInterval(recover,30000):null;interval?.unref();if(autoRecover)setImmediate(recover).unref();
  const dataBrowser=createReceivedDataBrowser({paperRoot,verifyPackage,getAccount:id=>byAccount(id).service.view(id),getChart:(id,code)=>byAccount(id).service.chart(id,code)});
  return {enqueue,retry,setEnabled,status,readiness,list,dataBrowser,view:id=>byAccount(id).service.view(id),chart:(id,code)=>byAccount(id).service.chart(id,code),advance:body=>byAccount(body.id).service.advance(body),exportAccount:id=>byAccount(id).service.exportAccount(id),close:()=>{closed=true;clearInterval(interval);},whenIdle:async()=>{while(active||entries().some(row=>['queued','copying','preparing'].includes(row.state))&&config.enabled){await delay(50);}},recover,processRecord:transfer};
}
