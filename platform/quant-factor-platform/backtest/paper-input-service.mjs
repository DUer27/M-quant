import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync,readdirSync,statSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {readCoreManifest,prepareCoreConfig,validateCoreData,CORE_WINDOW} from './core-data.mjs';
import {inspectLongSnapshot} from './long-data.mjs';
import {dailyStrategySpec} from './spec.mjs';
import {PAPER_INPUT_SOURCE,PAPER_INPUT_STRATEGIES,validatePaperInputContract} from './paper-input-contract.mjs';
const HEX=/^[a-f0-9]{64}$/;
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const read=file=>JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const fail=(message,status=409)=>{throw Object.assign(Error(message),{status,code:'PAPER_INPUT_BLOCKED'});};
const atomic=(file,value)=>{mkdirSync(dirname(file),{recursive:true});const temp=file+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(value));renameSync(temp,file);};
export function loadPaperInput(projectRoot,id,{storageRoot=join(projectRoot,'outputs/paper-backtest-inputs')}={}){
  if(!HEX.test(id||''))fail('模拟盘回测快照ID无效',400);
  const directory=join(storageRoot,'snapshots',id),file=join(directory,'data.json');if(!existsSync(file))fail('模拟盘回测快照不存在，请先准备冻结输入',404);
  if(!existsSync(join(directory,'manifest.json')))fail('模拟盘回测快照清单缺失，请重新准备冻结输入',404);
  const bytes=readFileSync(file),manifest=read(join(directory,'manifest.json'));if(sha(bytes)!==id||manifest.snapshotId!==id||manifest.sha256!==id||manifest.dataSource!=='paper-daily')fail('模拟盘回测快照SHA-256或身份不一致');
  const snapshot=JSON.parse(bytes);validatePaperInputContract(snapshot);if(snapshot.source!==PAPER_INPUT_SOURCE||JSON.stringify(manifest.inputBinding)!==JSON.stringify(snapshot.paperInput))fail('不是身份一致的模拟盘回测输入');
  return {snapshot,manifest,file};
}
export function createPaperInputService({projectRoot,python='python',storageRoot=join(projectRoot,'outputs/paper-backtest-inputs'),workerFactory,now=()=>new Date()}={}){
  let active=null,cache=null;
  const latest=()=>{try{return read(join(storageRoot,'latest-snapshot.json'));}catch(e){if(e.code==='ENOENT')return null;throw e;}};
  const compact=manifest=>manifest?{snapshotId:manifest.snapshotId,dataSource:manifest.dataSource,createdAt:manifest.createdAt,period:manifest.period,stocks:manifest.stocks,sessions:manifest.sessions,bytes:manifest.bytes,
    strategies:manifest.strategies,counts:manifest.inputBinding.counts,metadataSnapshotId:manifest.inputBinding.metadataSnapshotId,publicationRunId:manifest.inputBinding.publicationRunId}:null;
  function resolve(id){if(!HEX.test(id||''))fail('模拟盘回测快照ID无效',400);const file=join(storageRoot,'snapshots',id,'data.json'),manifestFile=join(storageRoot,'snapshots',id,'manifest.json');if(!existsSync(file)||!existsSync(manifestFile))fail('指定模拟盘回测输入或清单缺失',404);const s=statSync(file),m=statSync(manifestFile),key=id+':'+s.size+':'+s.mtimeMs+':'+m.size+':'+m.mtimeMs;if(cache?.key!==key)cache={key,value:loadPaperInput(projectRoot,id,{storageRoot})};return cache.value;}
  function status(){
    let publication=null,metadata=null,reason=null,prerequisitesReady=false;try{const saved=read(join(projectRoot,'outputs/live-market-data/paper-market/daily-records.json'));if(saved.schema!=='mquant.paper-daily-records.v1'||!Object.keys(saved.codes||{}).length)fail('尚无有效的模拟盘日K发布回执');publication={target:saved.target,runId:saved.last_run,published:Object.keys(saved.codes).length,latestVerified:saved.last_codes?.length||0};metadata=readCoreManifest(projectRoot);if(!existsSync(join(projectRoot,'outputs/core-backtest/snapshots',metadata.snapshotId,'data.json')))fail('审计快照数据文件缺失，不能仅凭清单准备回测');if(!existsSync(join(projectRoot,'outputs/core-backtest/preparation/formula/original-script.py')))fail('原公式离线脚本缺失，不能准备模拟盘回测');prerequisitesReady=true;}catch(e){reason=e.message;}
    const saved=readStatus();let snapshots=[];const directory=join(storageRoot,'snapshots');
    if(existsSync(directory))snapshots=readdirSync(directory).filter(id=>HEX.test(id)&&existsSync(join(directory,id,'manifest.json'))&&existsSync(join(directory,id,'data.json'))).flatMap(id=>{try{return [compact(read(join(directory,id,'manifest.json')))];}catch{return [];}}).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,20);
    const available=latest(),usableLatest=available&&snapshots.find(row=>row.snapshotId===available.snapshotId);
    if(available&&!usableLatest&&!reason)reason='上次冻结输入文件缺失或清单无效，请重新准备；不会切换为其他来源';
    const annual=inspectLongSnapshot(projectRoot);
    return {source:'paper-daily',publication,metadata:metadata?{snapshotId:metadata.snapshotId,period:metadata.period,stocks:metadata.stocks}:null,
      supportedStrategies:PAPER_INPUT_STRATEGIES,availableRange:CORE_WINDOW,canPrepare:prerequisitesReady,reason,preparation:saved,
      latest:usableLatest||null,snapshots,fullMarket:{canRunBacktest:false,reasons:['模拟盘行情覆盖与策略准入分别核验；当前独立状态、历史成分、公司行动及基准审计覆盖沪深300的已声明窗口',annual.available?'年度引擎的数据来源与本输入分开，不能用现有股票名单回填历史成分':annual.message]},
      boundary:'交易日日K实际读取模拟盘发布版本并重新计算原公式；停牌估值和交易/ST状态等固定取已审计元数据，不补造未知交易日。'};
  }
  function readStatus(){let saved={state:'not_started'};try{saved=read(join(storageRoot,'preparation-status.json'));}catch(e){if(e.code!=='ENOENT')throw e;}return saved.state==='running'&&!active?{...saved,state:'interrupted',error:'准备进程已退出，之前的快照保留，可重新准备'}:saved;}
  function prepare(body={}){
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length)fail('准备模拟盘输入不接受自定义路径、股票替换或行情内容',400);
    if(active)return readStatus();
    const jobId=randomUUID(),job={jobId,state:'running',startedAt:now().toISOString(),progress:{phase:'starting',processed:0,total:300}};
    atomic(join(storageRoot,'preparation-status.json'),job);
    let worker;const failed=message=>{if(active?.jobId!==jobId)return;active=null;atomic(join(storageRoot,'preparation-status.json'),{...job,state:'failed',error:message,finishedAt:now().toISOString()});};
    try{worker=(workerFactory||((url,options)=>new Worker(url,options)))(new URL('./paper-input-worker.mjs',import.meta.url),{execArgv:[],workerData:{projectRoot,storageRoot,python,jobId}});active={jobId,worker};
      worker.on('message',event=>{if(active?.jobId!==jobId)return;try{if(event.type==='progress')atomic(join(storageRoot,'preparation-status.json'),{...job,progress:event.progress});
        else if(event.type==='result'){resolve(event.manifest.snapshotId);atomic(join(storageRoot,'preparation-status.json'),{...job,state:'ready',snapshotId:event.manifest.snapshotId,finishedAt:now().toISOString(),progress:{phase:'completed',processed:300,total:300}});active=null;}
        else if(event.type==='failure')failed(event.message);}catch(e){failed(e.message);}});
      worker.on('error',e=>failed(e.message));worker.on('exit',code=>failed('模拟盘输入准备进程退出（'+code+'），原快照保留'));
    }catch(e){active={jobId};failed(e.message);}
    return readStatus();
  }
  function preflight(body,id){
    const common={strategy:{id:body?.strategyId,name:dailyStrategySpec(body?.strategyId)?.name||body?.strategyId},requestedRange:{start:body?.start,end:body?.end},metrics:null,trades:null,dailyNav:null};
    try{
      if(!body||Object.keys(body).some(key=>!['strategyId','start','end','universeId'].includes(key))||!PAPER_INPUT_STRATEGIES.includes(body.strategyId))fail('该策略尚未接通模拟盘冻结输入，当前支持核心量价与K线辅助确认');
      const {snapshot,manifest}=resolve(id),prepared=prepareCoreConfig({strategy:{id:body.strategyId},period:{start:body.start,end:body.end,endPolicy:'explicit'},universe:{id:body.universeId}}),audit=validateCoreData(snapshot,prepared.config).audit;
      return {...common,decision:'ready',canRunBacktest:true,blockers:[],archive:{scope:'paper_daily_snapshot',runId:manifest.snapshotId,files:manifest.stocks,rows:manifest.inputBinding.counts.paperRows,rangeCoverageVerified:true,currentFileHashesVerified:true},dataAudit:audit,note:status().boundary,signalTiming:'after_close',executionTiming:'next_open'};
    }catch(e){return {...common,decision:'blocked',canRunBacktest:false,blockers:[{code:e.code||'PAPER_INPUT_BLOCKED',message:e.message}],note:'不回退为其他来源或策略的结果'};}
  }
  function validateConfig(config,id){const {snapshot}=resolve(id);if(!PAPER_INPUT_STRATEGIES.includes(config?.strategy?.id))fail('该策略尚未接通模拟盘冻结输入');const prepared=prepareCoreConfig(config);if(prepared.config.universe.id!=='csi300'||snapshot.period.start>prepared.config.period.start||snapshot.period.end<prepared.config.period.end)fail('模拟盘回测当前只开放已审计的沪深300窗口');validateCoreData(snapshot,prepared.config);return prepared;}
  return {status,prepare,resolve,preflight,validateConfig};
}
