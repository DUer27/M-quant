import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync,readdirSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {readCoreSnapshot,prepareCoreConfig,validateCoreData} from './backtest/core-data.mjs';
import {inspectLongSnapshot} from './backtest/long-data.mjs';
import {dailyStrategySpec} from './backtest/spec.mjs';
import {canonicalJson} from './backtest/contracts.mjs';
import {KLINE_FORMULA_SHA256} from './backtest/kline-factors.mjs';
import {loadPaperInput} from './backtest/paper-input-service.mjs';

const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const read=file=>JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const fail=(message,status=409)=>{throw Object.assign(Error(message),{status});};
const atomic=(file,data)=>{mkdirSync(join(file,'..'),{recursive:true});const tmp=file+'.'+randomUUID()+'.tmp';writeFileSync(tmp,JSON.stringify(data));renameSync(tmp,file);};
const same=(a,b)=>canonicalJson(a)===canonicalJson(b);
const cents=value=>Math.round((value||0)*100);
const money=value=>Math.round(value)/100;
const fillKeys=['signalDate','date','time','code','name','side','quantity','open','price','gross','commission','stampDuty','transferFee','accountingFees','slippageImpact','cashAfter','cashDelta'];
const fillsBusiness=rows=>rows.map(row=>Object.fromEntries(fillKeys.map(key=>[key,row[key]])));
const fees=rows=>Object.fromEntries(['commission','stampDuty','transferFee','accountingFees','slippageImpact'].map(key=>[key,money(rows.reduce((sum,row)=>sum+cents(row[key]),0))]));

export function comparePaperDay(frame,reference){
  const day=reference.daily.find(row=>row.date===frame.date);
  if(!day)fail('对照回测缺少模拟日的账户记录');
  const refFills=reference.fills.filter(row=>row.date<=frame.date),actualFees=fees(frame.fills),referenceFees=fees(refFills);
  const cashDelta=money(cents(frame.account.cash)-cents(day.cash));
  const equityDelta=money(cents(frame.account.equity)-cents(day.equity));
  const checks={cash:cashDelta===0,equity:equityDelta===0,
    holdings:same(frame.account.holdings,day.holdings),fees:same(actualFees,referenceFees),
    fills:same(fillsBusiness(frame.fills),fillsBusiness(refFills)),
    signals:same(frame.signals,reference.signals.filter(row=>row.date<=frame.date))};
  return {date:frame.date,matched:Object.values(checks).every(Boolean),checks,cashDelta,equityDelta,
    fees:actualFees,referenceFees,referenceAccount:day};
}

// A separate historical strategy replay namespace; legacy paper accounts are never opened for writing.
export function createPaperBacktest({projectRoot,storageRoot=join(projectRoot,'outputs/live-market-data/paper-backtest'),now=()=>new Date(),workerFactory}={}){
  let active=null;
  const traceCache=new Map(),chartCache=new Map();
  const folder=id=>{if(!UUID.test(id||''))fail('模拟账户ID无效',400);return join(storageRoot,id);};
  function meta(id){
    const path=join(folder(id),'account.json');if(!existsSync(path))fail('未找到回测联动账户',404);const data=read(path);
    if(data.schema!=='paper-backtest.v1'||data.id!==id||!Number.isSafeInteger(data.revision)||!Number.isSafeInteger(data.cursor)||data.cursor<0||!/^[a-f0-9]{64}$/.test(data.snapshotId||''))fail('模拟账户格式或身份无效');
    if(prepareCoreConfig(data.config).configHash!==data.configHash)fail('模拟账户配置身份不一致，保留原文件等待核查');
    return data;
  }
  function list(){
    if(!existsSync(storageRoot))return [];
    return readdirSync(storageRoot).filter(id=>UUID.test(id)&&existsSync(join(storageRoot,id,'account.json'))).map(id=>summary(meta(id))).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  }
  function summary(account){
    const interrupted=account.status==='preparing'&&active?.id!==account.id;
    return {id:account.id,createdAt:account.createdAt,strategyName:account.strategyName,referenceRunId:account.referenceRunId,
      status:interrupted?'interrupted':account.status,revision:account.revision,currentDate:account.currentDate??null,
      cursor:account.cursor,totalDays:account.totalDays,period:account.config.period,snapshotId:account.snapshotId,
      error:interrupted?'准备进程已退出，请从原回测重新创建独立账户':account.error||null};
  }
  function reference(id){
    if(!UUID.test(id||''))fail('回测任务ID无效',400);
    const directory=join(projectRoot,'outputs/core-backtest/runs',id),jobFile=join(directory,'job.json'),resultFile=join(directory,'result.json');
    if(!existsSync(jobFile)||!existsSync(resultFile))fail('成功回测的完整归档缺失，不能创建模拟账户');
    const job=read(jobFile),bytes=readFileSync(resultFile),report=JSON.parse(bytes);
    if(job.status!=='succeeded'||report.status!=='succeeded'||job.runId!==id||report.runId!==id)fail('只接受成功完成且身份一致的回测');
    if(!dailyStrategySpec(job.strategyId))fail('此策略尚未接通日K联动执行器；请使用核心量价或K线辅助确认策略');
    if((job.dataSource==='paper-daily')!==(report.provenance?.inputDataSource==='paper-daily'))fail('回测归档的行情来源身份不一致');
    if(job.strategyId==='kline_assisted_confirmation'&&report.provenance?.formulaSha256!==KLINE_FORMULA_SHA256)fail('原K线辅助回测的公式版本与当前执行器不同，请重新运行回测后再创建模拟账户');
    const prepared=prepareCoreConfig(job.config);
    if(prepared.configHash!==job.configHash||prepared.configHash!==report.configHash||!same(prepared.config,report.config)||job.snapshotId!==report.provenance?.snapshotId)fail('回测配置或数据身份不一致');
    if(!Array.isArray(report.daily)||!report.daily.length||!report.checks?.cashLedger||!report.checks?.dailyPnlBalance)fail('回测账户对账或逐日记录未通过');
    return {job,report,bytes,prepared};
  }
  function references(){
    const base=join(projectRoot,'outputs/core-backtest/runs');if(!existsSync(base))return [];
    return readdirSync(base).filter(id=>UUID.test(id)&&existsSync(join(base,id,'job.json'))).flatMap(id=>{
      try{const job=read(join(base,id,'job.json'));if(job.status!=='succeeded')return [];
        const supported=!!dailyStrategySpec(job.strategyId),full=existsSync(join(base,id,'result.json'));
        const formulaChanged=supported&&full&&job.strategyId==='kline_assisted_confirmation'&&read(join(base,id,'result.json')).provenance?.formulaSha256!==KLINE_FORMULA_SHA256;
        const snapshotAvailable=job.dataSource==='paper-daily'?existsSync(join(projectRoot,'outputs/paper-backtest-inputs/snapshots',job.snapshotId,'data.json')):null;
        return [{runId:id,strategyId:job.strategyId,name:dailyStrategySpec(job.strategyId)?.name||job.strategyId,createdAt:job.createdAt,dataSource:job.dataSource||'audited-core',snapshotAvailable,
          period:job.config.period,initialCash:job.config.account.initialCash,snapshotId:job.snapshotId,available:supported&&full&&!formulaChanged&&snapshotAvailable!==false,
          reason:!supported?'此策略尚未接通联动执行器':!full?'完整回测归档缺失':formulaChanged?'公式版本已变化，请重新运行回测':snapshotAvailable===false?'此回测的模拟盘冻结输入缺失':null}];
      }catch{return [];}
    }).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  }
  function readiness(){
    let core;
    try{const {manifest,snapshot}=readCoreSnapshot(projectRoot);core={available:true,snapshotId:manifest.snapshotId,stocks:Object.keys(snapshot.stocks).length,period:manifest.period,
      message:'数据文件SHA-256已核对；创建时继续核查策略、历史成分、预热及交易状态'};}
    catch(e){core={available:false,message:e.message};}
    const annual=inspectLongSnapshot(projectRoot);
    return {mode:'historical_strategy_replay',core,annual:{available:false,filePresent:annual.available,code:annual.code||'ANNUAL_REPLAY_NOT_CONNECTED',message:annual.available?'年度数据尚未接通本联动执行器':annual.message},
      references:references(),accounts:list(),activeAccountId:active?.id||null,
      boundary:'历史策略回放：后台独立重算固定区间，前台逐日揭示；收盘信号、下一交易日开盘代理成交。不是实时行情交易。'};
  }
  function codeHashes(){
    const base=fileURLToPath(new URL('.',import.meta.url)),files=['paper-backtest-worker.mjs'];
    const walk=(relative)=>{for(const entry of readdirSync(join(base,relative),{withFileTypes:true})){const name=relative+'/'+entry.name;if(entry.isDirectory())walk(name);else if(/\.(mjs|json)$/.test(name))files.push(name);}};
    walk('backtest');return Object.fromEntries(files.sort().map(name=>[name,sha(readFileSync(join(base,name)))]));
  }
  function begin(body={}){
    if(Object.keys(body).some(key=>!['referenceRunId','requestId'].includes(key))||!UUID.test(body.requestId||''))fail('创建仅接受回测任务ID和唯一请求ID',400);
    if(existsSync(storageRoot))for(const id of readdirSync(storageRoot).filter(id=>UUID.test(id))){const path=join(storageRoot,id,'account.json');if(existsSync(path)){const previous=read(path);if(previous.requestId===body.requestId){if(previous.referenceRunId!==body.referenceRunId)fail('请求ID已绑定另一回测');return view(id);}}}
    if(active)fail('已有联动账户正在准备，请等待完成');
    const ref=reference(body.referenceRunId),current=ref.job.dataSource==='paper-daily'?loadPaperInput(projectRoot,ref.job.snapshotId):readCoreSnapshot(projectRoot),{manifest,snapshot}=current;
    if(ref.job.snapshotId!==manifest.snapshotId)fail('此回测快照与当前已部署快照不同，请先准备对应数据');
    if(ref.job.strategyId==='core_volume_price_trend_v1'&&ref.report.provenance?.formulaSha256!==snapshot.formula?.formulaSha256)fail('原核心量价回测的公式身份与当前快照不同，请重新运行回测');
    const data=validateCoreData(snapshot,ref.prepared.config),id=randomUUID(),directory=folder(id);
    const account={schema:'paper-backtest.v1',id,requestId:body.requestId,referenceRunId:body.referenceRunId,
      createdAt:now().toISOString(),status:'preparing',revision:0,cursor:0,currentDate:null,totalDays:data.dates.length,
      config:ref.prepared.config,configHash:ref.prepared.configHash,snapshotId:manifest.snapshotId,
      strategyName:dailyStrategySpec(ref.job.strategyId).name,referenceSha256:sha(ref.bytes),codeHashes:codeHashes()};
    // Freeze the original reference separately. It is used only for comparison, never as the execution trace.
    mkdirSync(directory,{recursive:true});writeFileSync(join(directory,'reference-private.json'),ref.bytes);atomic(join(directory,'account.json'),account);
    const finishFailure=message=>{try{const current=meta(id);if(current.status==='preparing')atomic(join(directory,'account.json'),{...current,status:'failed',error:message,revision:current.revision+1});}catch{/* Preserve a damaged account; never crash the shared service or publish partial state. */}finally{if(active?.id===id)active=null;}};
    try{
      const worker=(workerFactory||((url,options)=>new Worker(url,options)))(new URL('./paper-backtest-worker.mjs',import.meta.url),{workerData:{accountId:id,config:account.config,snapshotId:account.snapshotId,
        snapshotFile:current.file||join(projectRoot,'outputs/core-backtest/snapshots',account.snapshotId,'data.json'),codeHashes:account.codeHashes}});
      active={id,worker};
      worker.on('message',event=>{if(active?.id!==id)return;try{
        if(event.type==='result'){
          const {report,frames}=event;
          if(report.runId!==id||report.configHash!==account.configHash||report.provenance.snapshotId!==account.snapshotId||report.engineVersion!==ref.report.engineVersion)fail('独立执行结果的数据、配置或引擎身份不匹配');
          if(!Array.isArray(frames)||frames.length!==data.dates.length||frames.some((frame,i)=>frame.date!==data.dates[i]))fail('独立执行的逐日状态不完整');
          const comparisons=frames.map(frame=>comparePaperDay(frame,ref.report));
          const trace=JSON.stringify({frames,comparisons}),traceHash=sha(trace);
          atomic(join(directory,'execution-private.json'),report);
          const temp=join(directory,'trace.json.tmp');writeFileSync(temp,trace);renameSync(temp,join(directory,'trace.json'));
          atomic(join(directory,'account.json'),{...account,status:frames.length===1?'completed':'ready',revision:1,currentDate:frames[0].date,traceHash,
            engineVersion:report.engineVersion,rulesHash:sha(canonicalJson({execution:report.config.execution,costs:report.config.costs,corporateActions:report.config.corporateActions,feeRules:report.feeRules,engineVersion:report.engineVersion})),preparedAt:now().toISOString()});
          active=null;
        }else if(event.type==='failure')finishFailure(event.message);
      }catch(e){finishFailure(e.message);}});
      worker.on('error',e=>finishFailure(e.message));worker.on('exit',code=>finishFailure('独立执行进程退出（'+code+'），未发布部分账户结果'));
    }catch(e){finishFailure(e.message);}
    return view(id);
  }
  function trace(account){
    const file=join(folder(account.id),'trace.json'),stat=statSync(file),key=account.traceHash+':'+stat.size+':'+stat.mtimeMs;
    if(traceCache.get(account.id)?.key!==key){const bytes=readFileSync(file);if(sha(bytes)!==account.traceHash)fail('模拟逐日归档SHA-256不匹配');traceCache.set(account.id,{key,data:JSON.parse(bytes)});if(traceCache.size>4)traceCache.delete(traceCache.keys().next().value);}
    return traceCache.get(account.id).data;
  }
  function view(id){
    const account=meta(id),base=summary(account);
    if(!['ready','completed'].includes(base.status))return base;
    const saved=trace(account),frame=saved.frames[account.cursor],comparison=saved.comparisons[account.cursor];
    if(!frame||frame.date!==account.currentDate||saved.frames.length!==account.totalDays)fail('模拟推进位置与逐日归档不一致');
    return {...base,mode:'historical_strategy_replay',config:account.config,configHash:account.configHash,
      binding:{snapshotId:account.snapshotId,referenceSha256:account.referenceSha256,rulesHash:account.rulesHash,engineVersion:account.engineVersion,codeHashes:account.codeHashes},
      frame,daily:saved.frames.slice(0,account.cursor+1).map(row=>row.account),comparison:{...comparison,
        checkedDays:account.cursor+1,mismatchedDays:saved.comparisons.slice(0,account.cursor+1).filter(row=>!row.matched).length}};
  }
  function advance(body={}){
    if(Object.keys(body).some(key=>!['id','expectedRevision'].includes(key)))fail('推进仅接受账户ID和版本号',400);
    const account=meta(body.id);
    if(!Number.isSafeInteger(body.expectedRevision)||body.expectedRevision!==account.revision)fail('账户已推进或版本已变化，请刷新后重试');
    if(account.status!=='ready')fail(account.status==='completed'?'已到固定快照最后交易日':'账户尚未准备完成');
    const saved=trace(account),cursor=account.cursor+1;
    if(!saved.frames[cursor])fail('没有可推进的交易日');
    atomic(join(folder(account.id),'account.json'),{...account,cursor,currentDate:saved.frames[cursor].date,revision:account.revision+1,status:cursor===saved.frames.length-1?'completed':'ready'});
    return view(account.id);
  }
  function chart(id,code){
    if(code&&!/^\d{6}$/.test(code))fail('股票代码须为6位数字',400);
    const account=meta(id),visible=view(id);if(!visible.frame)fail('账户尚未准备完成，不能读取个股行情');
    const refFile=join(folder(id),'reference-private.json'),refBytes=readFileSync(refFile);if(sha(refBytes)!==account.referenceSha256)fail('原回测绑定归档SHA-256不符');
    const ref=JSON.parse(refBytes);if(ref.provenance?.snapshotId!==account.snapshotId||ref.configHash!==account.configHash)fail('个股行情与账户来源绑定不一致');
    const paper=ref.provenance.inputDataSource==='paper-daily',file=join(projectRoot,'outputs',paper?'paper-backtest-inputs':'core-backtest','snapshots',account.snapshotId,'data.json');
    if(!existsSync(file))fail('此账户绑定的日K快照缺失，不能改用最新行情',404);
    const stat=statSync(file),manifest=paper?join(file,'../manifest.json'):null,mstat=manifest&&existsSync(manifest)?statSync(manifest):null,key=account.snapshotId+':'+stat.size+':'+stat.mtimeMs+':'+(mstat?.size||0)+':'+(mstat?.mtimeMs||0);
    if(chartCache.get(account.snapshotId)?.key!==key){let snapshot;if(paper)snapshot=loadPaperInput(projectRoot,account.snapshotId).snapshot;else{const bytes=readFileSync(file);if(sha(bytes)!==account.snapshotId)fail('个股日K快照SHA-256不符');snapshot=JSON.parse(bytes);}chartCache.set(account.snapshotId,{key,snapshot});if(chartCache.size>2)chartCache.delete(chartCache.keys().next().value);}
    const snapshot=chartCache.get(account.snapshotId).snapshot,frame=visible.frame;
    const codes=new Set([...(snapshot.memberships[account.currentDate]?.members||[]).map(m=>m.code.split('.').at(-1)),...frame.account.holdings.map(p=>p.code),...frame.fills.map(f=>f.code),...frame.orders.map(o=>o.code)]);
    code=code||frame.fills.at(-1)?.code||frame.account.holdings[0]?.code||frame.orders[0]?.code||[...codes].sort()[0];
    if(!codes.has(code)||!snapshot.stocks[code])fail('该股不在当前模拟日的股票范围内',404);
    const stock=snapshot.stocks[code],bars=stock.bars.filter(b=>b.date<=account.currentDate).slice(-240).map(b=>({date:b.date,open:+b.open,high:+b.high,low:+b.low,close:+b.close,volume:+b.volume,tradestatus:b.tradestatus}));
    return {accountId:id,revision:account.revision,currentDate:account.currentDate,snapshotId:account.snapshotId,adjust:'none',source:paper?'模拟盘冻结日K + 固定审计状态':'账户绑定审计日K',code,name:stock.name,bars,symbols:[...codes].sort().filter(c=>snapshot.stocks[c]).map(c=>({code:c,name:snapshot.stocks[c].name}))};
  }
  return {readiness,list,begin,view,advance,chart,exportAccount:view};
}
