import {describeFractionalAllocation} from '../assets/fractional-shares.js';
import {createRunPreview} from './run-preview.mjs';
import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync,readdirSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {Worker} from 'node:worker_threads';
import {readCoreManifest,readCoreSnapshot,validateCoreData,prepareCoreConfig,CORE_DEFAULT_CONFIG,CORE_WINDOW,snapshotUniverse} from './core-data.mjs';
import {FIRST_STRATEGY_SPEC,METRIC_DEFINITIONS,DAILY_STRATEGY_SPECS,dailyStrategySpec} from './spec.mjs';
import {POOL_STRATEGIES,poolStrategy} from './pool-strategies.mjs';
import {inspectPoolSnapshot,readPoolSnapshot,poolDefaultConfig,preparePoolConfig,validatePoolData} from './pool-data.mjs';
import {csvText,createChartSvg} from '../assets/data-backtest-io.js';
import {saveReportView,readReportView,completedProgress} from './report-view.mjs';
import {assembledDefaultConfig,prepareAssembledConfig,validateAssembledData,publishedAssembledStrategy} from './assembled-data.mjs';
const read=path=>JSON.parse(readFileSync(path,'utf8'));
const atomic=(path,value)=>{mkdirSync(join(path,'..'),{recursive:true});const temp=path+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(value,null,2));renameSync(temp,path);};
const error=(message,status=400)=>Object.assign(Error(message),{status});
export function createCoreBacktestService({projectRoot,now=()=>new Date(),workerFactory,onCompleted,getDefinitions=()=>[],recoverInterrupted=true}={}){
  const root=join(projectRoot,'outputs/core-backtest'),runs=join(root,'runs');mkdirSync(runs,{recursive:true});let active=null,cache=null;
  if(recoverInterrupted)for(const id of readdirSync(runs))if(/^[a-f0-9-]{36}$/.test(id)&&existsSync(join(runs,id,'job.json'))){const job=read(join(runs,id,'job.json'));if(job.runtime!=='mquant.python-strategy.v1'&&['queued','running','cancelling'].includes(job.status))atomic(join(runs,id,'job.json'),{...job,status:'interrupted',finishedAt:now().toISOString(),error:'平台重启，任务中断；未发布部分结果'});}
  const assembled=id=>(getDefinitions()||[]).find(row=>row?.id===id&&row.kind!=='python_strategy'&&row.source?.module==='quant-engineer');
  function load(verify=false){const manifest=readCoreManifest(projectRoot),path=join(root,'snapshots',manifest.snapshotId,'data.json'),stat=statSync(path),key=manifest.snapshotId+':'+stat.size+':'+stat.mtimeMs;if(verify||cache?.key!==key)cache={key,...readCoreSnapshot(projectRoot)};return cache;}
  function prepareConfig(input={}){
    const definition=assembled(input.strategy?.id);
    if(!definition)throw error('未找到已确认入池的组合策略',404);
    return prepareAssembledConfig(input,definition);
  }
  function get(id){if(!/^[a-f0-9-]{36}$/.test(id||''))throw error('任务ID无效');const path=join(runs,id,'job.json');if(!existsSync(path))throw error('未找到原策略回测任务',404);return completedProgress(read(path));}
  function list(){return readdirSync(runs).filter(id=>/^[a-f0-9-]{36}$/.test(id)&&existsSync(join(runs,id,'job.json'))).map(get).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,20);}
  function result(id){if(get(id).status!=='succeeded')throw error('该任务未成功完成，不展示收益',409);return read(join(runs,id,'result.json'));}
  function resultFile(id){if(get(id).status!=='succeeded')throw error('该任务未成功完成，不展示收益',409);const file=join(runs,id,'result.json');if(!existsSync(file))throw error('完整报告文件缺失，请检查服务器归档',404);return file;}
  function summary(id){resultFile(id);return readReportView(join(runs,id));}
  function spec(){
    let canRun=false,manifest=null,audit=null,reason=null,preparation=null;const defaults=structuredClone(CORE_DEFAULT_CONFIG);
    try{const data=load();manifest=data.manifest;defaults.universe.id=snapshotUniverse(data.snapshot).id;audit=validateCoreData(data.snapshot,prepareCoreConfig(defaults).config).audit;canRun=true;}catch(e){reason=e.message;if(existsSync(join(root,'preparation/status.json')))preparation=read(join(root,'preparation/status.json'));}
    const strategies=DAILY_STRATEGY_SPECS.map(strategy=>{
      const config={...structuredClone(defaults),strategy:{id:strategy.id,version:'v1',variant:strategy.variant}};
      let available=false,error=reason,checked=null;
      if(manifest)try{
        const prepared=prepareCoreConfig(config);cache.strategyAudits??=new Map();
        if(!cache.strategyAudits.has(prepared.configHash))cache.strategyAudits.set(prepared.configHash,validateCoreData(cache.snapshot,prepared.config).audit);
        checked=cache.strategyAudits.get(prepared.configHash);available=true;error=null;
      }catch(e){error=e.message;}
      return {id:strategy.id,name:strategy.name,variant:strategy.variant,canRunBacktest:available,availableRange:CORE_WINDOW,defaultConfig:config,audit:checked,reason:error};
    });
    for(const strategy of POOL_STRATEGIES){
      let config=poolDefaultConfig(strategy,CORE_WINDOW),available=false,checked=null,error=null;
      try{const current=inspectPoolSnapshot(projectRoot,strategy.id);
        if(!current.manifest.period?.start||!current.manifest.period?.end)throw new Error('策略输入清单缺少覆盖区间');
        config=poolDefaultConfig(strategy,current.manifest.period);available=true;
      }catch(e){error=e.message;}
      strategies.push({id:strategy.id,name:strategy.name,variant:config.strategy.variant,canRunBacktest:available,availableRange:config.period,defaultConfig:config,audit:checked,reason:error,requiresRuntimeAudit:true});
    }
    for(const definition of (getDefinitions()||[]).filter(row=>row?.source?.module==='quant-engineer'&&row.kind!=='python_strategy')){
      let config=null,available=false,checked=null,error=null,configurable=false;
      try{
        const published=publishedAssembledStrategy(definition);config=assembledDefaultConfig(definition);configurable=true;
        const current=load(),prepared=prepareAssembledConfig(config,definition);current.assembledAudits??=new Map();
        const key=published.definitionSha256+':'+prepared.configHash;
        if(!current.assembledAudits.has(key))current.assembledAudits.set(key,validateAssembledData(current.snapshot,prepared.config,definition).audit);
        checked=current.assembledAudits.get(key);available=true;
      }catch(e){error=e.message;}
      strategies.push({id:definition.id,name:definition.name,variant:config?.strategy.variant,canConfigure:configurable,canRunBacktest:available,availableRange:CORE_WINDOW,defaultConfig:config,audit:checked,reason:error,lockedStrategyRules:true});
    }
    return {canRun:canRun||strategies.some(row=>row.canRunBacktest),canRunBacktest:strategies.some(row=>row.canRunBacktest),strategy:FIRST_STRATEGY_SPEC,strategies,availableRange:CORE_WINDOW,defaults,metricDefinitions:METRIC_DEFINITIONS,
      snapshot:manifest,audit,reason,preparation,activeRunId:active?.id||null,recentRuns:list(),
      availableUniverses:canRun?[defaults.universe.id]:[],supportedSnapshotUniverses:['csi300','csi500','all_a'],
      scope:'核心量价历史OHLCV重建版 / 本次完整历史快照 / 当前验收费用区间；股票池必须与快照及因子截面一致',
      conditionalBlock:'未知公司行动、冲突明细、缺少上市日的送转、严格模式下的零碎股或ST专门规则涉及持仓时停止；红利税为显式固定税率模拟'};
  }
  function preflight(body){
    const definition=assembled(body?.strategyId);
    if(definition){
      try{
        if(Object.keys(body).some(key=>!['strategyId','start','end','universeId'].includes(key)))throw error('组合策略数据检查只接受策略ID、日期和股票池');
        const {snapshot,manifest}=load(true),config=assembledDefaultConfig(definition);
        if(body.start!=null)config.period.start=body.start;if(body.end!=null)config.period.end=body.end;if(body.universeId!=null)config.universe.id=body.universeId;
        const prepared=prepareAssembledConfig(config,definition),audit=validateAssembledData(snapshot,prepared.config,definition).audit;
        return {strategy:{id:definition.id,name:definition.name},requestedRange:prepared.config.period,decision:'ready',canRunBacktest:true,blockers:[],dataAudit:audit,
          archive:{scope:'assembled_strategy_snapshot',runId:manifest.snapshotId,files:Object.keys(snapshot.stocks).length,rangeCoverageVerified:true,currentFileHashesVerified:true},
          metrics:null,trades:null,dailyNav:null,signalTiming:'after_close',executionTiming:'next_open',note:'已核对冻结成品、原公式、逐日历史成分、126条因子预热日线、交易状态及公司行动；只放行本次区间。'+audit.limitations.join('；')};
      }catch(e){return {strategy:{id:definition.id,name:definition.name},requestedRange:{start:body.start,end:body.end},decision:'blocked',canRunBacktest:false,blockers:[{code:e.code||'ASSEMBLED_DATA_BLOCKED',message:e.message}],metrics:null,trades:null,dailyNav:null};}
    }
    if(poolStrategy(body?.strategyId)){
      try{if(Object.keys(body).some(key=>!['strategyId','start','end','universeId'].includes(key)))throw error('策略数据检查只接受策略ID、日期和股票池');
        const current=readPoolSnapshot(projectRoot,body.strategyId),config=poolDefaultConfig(poolStrategy(body.strategyId),current.snapshot.period);
        if(body.start)config.period.start=body.start;if(body.end)config.period.end=body.end;if(body.universeId)config.universe.id=body.universeId;
        const prepared=preparePoolConfig(config,current.snapshot),checked=validatePoolData(current.snapshot,prepared.config);
        return {strategy:{id:body.strategyId,name:poolStrategy(body.strategyId).name},requestedRange:config.period,decision:'ready',canRunBacktest:true,blockers:[],dataAudit:checked.audit,archive:{scope:'pool_strategy_snapshot',files:Object.keys(current.snapshot.stocks).length,runId:current.manifest.snapshotId,rangeCoverageVerified:true,currentFileHashesVerified:true},signalTiming:'after_close',executionTiming:'next_open',metrics:null,trades:null,dailyNav:null,note:poolStrategy(body.strategyId).boundary+'；'+current.snapshot.sourcePolicy};
      }catch(e){return {strategy:{id:body.strategyId,name:poolStrategy(body.strategyId).name},requestedRange:{start:body.start,end:body.end},decision:'blocked',canRunBacktest:false,blockers:[{code:e.code||'POOL_DATA_BLOCKED',message:e.message}],metrics:null,trades:null,dailyNav:null};}
    }
    if(!body||!dailyStrategySpec(body.strategyId)||Object.keys(body).some(k=>!['strategyId','start','end','universeId'].includes(k)))throw error('日线策略检查仅接受strategyId、start、end、universeId');
    const range={start:body.start??CORE_WINDOW.start,end:body.end??CORE_WINDOW.end};
    try{
      const {snapshot,manifest}=load(),prepared=prepareCoreConfig({strategy:{id:body.strategyId},period:{...range,endPolicy:'explicit'},universe:{id:body.universeId??snapshotUniverse(snapshot).id}}),audit=validateCoreData(snapshot,prepared.config).audit;
      return {strategy:{id:body.strategyId,name:dailyStrategySpec(body.strategyId).name},requestedRange:range,decision:'ready',canRunBacktest:true,blockers:[],dataAudit:audit,
        archive:{scope:'core_strategy_snapshot',runId:manifest.snapshotId,actualEnd:manifest.period.end,files:manifest.stocks,rows:Object.values(snapshot.stocks).reduce((n,s)=>n+s.bars.length,0),backtestEligible:true,rangeCoverageVerified:true,currentFileHashesVerified:true},
        metrics:null,trades:null,dailyNav:null,signalTiming:'after_close',executionTiming:'next_open',note:'本次只放行明确策略及小区间快照；历史成分逐日检查，复权仅用于因子，成交使用原价。'+spec().conditionalBlock};
    }catch(e){return {strategy:{id:body.strategyId,name:dailyStrategySpec(body.strategyId).name},requestedRange:range,decision:'blocked',canRunBacktest:false,blockers:[{code:e.code||'CORE_SNAPSHOT_REQUIRED',message:e.message}],archive:null,metrics:null,trades:null,dailyNav:null,note:'缺失条件不以固定名单或其他策略结果替代'};}
  }
  function saveArtifacts(directory,report){
    const table=(name,keys,rows)=>writeFileSync(join(directory,name),csvText([keys,...rows.map(row=>keys.map(key=>row[key]))]));
    table('fills.csv',['signalDate','date','code','name','side','quantity','open','price','commission','stampDuty','transferFee','cashAfter'],report.fills);
    table('orders.csv',['id','signalDate','code','side','quantity','filledQuantity','remaining','status','reason'],report.orders);
    table('daily.csv',['date','nav','benchmarkNav','cash','marketValue','dividendsReceivable','equity','balanceVariance'],report.daily);
    table('corporate-actions.csv',['date','actionId','code','phase','eligibleQuantity','grossDividend','dividendTax','incomeDelta','cashDelta','bonusQuantity','listingDate','receivableAfter','message'],report.corporateActionLedger);
    for(const [name,value]of [['events.json',report.events],['signals.json',report.signals],['data-audit.json',report.dataAudit],['corporate-actions.json',{summary:report.corporateActions,entries:report.corporateActionLedger}]])atomic(join(directory,name),value);
    const fraction=report.corporateActions?.fractionalAllocation;
    if(fraction)atomic(join(directory,'fractional-allocations.json'),{summary:fraction,entries:report.corporateActionLedger.filter(row=>row.phase==='fractional_allocation')});
    for(const mode of ['return','drawdown'])writeFileSync(join(directory,mode+'.svg'),createChartSvg(report,mode));
    writeFileSync(join(directory,'REPORT.md'),`# ${report.strategy.id===FIRST_STRATEGY_SPEC.id?'核心量价策略':report.strategy.name}回测\n\n运行ID：${report.runId}\n\n策略：${report.strategy.name}\n\n区间：${report.actualRange.start} 至 ${report.actualRange.end}，${report.observations}个交易日。\n\n- 股票池：${report.config.universe.id}；成分口径：${report.config.universe.membership}\n- 初始资金：${report.config.account.initialCash}元\n- 期末资产：${report.finalAccount.equity}元\n- 扣费后策略收益：${(report.metrics.strategy_return*100).toFixed(4)}%\n- 基准${report.config.benchmark.id}收益：${(report.metrics.benchmark_return*100).toFixed(4)}%\n- 最大回撤：${(report.metrics.max_drawdown*100).toFixed(4)}%\n- 调仓信号：${report.signals.length}次；实际成交${report.fills.length}笔\n- 现金费用：${report.fees.accountingFees}元；滑点已进入价格，不重复扣费\n\n数据快照：${report.provenance.snapshotId}\n\n原公式：${report.provenance.formulaSha256}\n\n${report.provenance.boundary}\n\n${report.provenance.executionModel}\n\n数据可见时间模型：${report.provenance.availabilityModel}\n\n税前红利：${report.corporateActions.grossDividends}元；模拟红利税：${report.corporateActions.dividendTax}元；期末应收红利：${report.corporateActions.dividendsReceivable}元。\n\n${report.corporateActions.taxNotice}\n\n${describeFractionalAllocation(report.corporateActions.fractionalAllocation)}\n\n未知公司行动、严格模式下的零碎股或ST专门规则仍会阻断。本次成功不代表所有区间和策略已经准入。所有成交、账户、费用、信号、指标和源代码哈希保存于同目录。\n`);
  }
  function create(input={},options={}){
    if(active)throw error('已有原策略任务正在运行',409);
    const requestedStrategyId=input.strategy?.id??FIRST_STRATEGY_SPEC.id;
    if(!dailyStrategySpec(requestedStrategyId)&&!poolStrategy(requestedStrategyId)&&!assembled(requestedStrategyId))throw Object.assign(error(`策略 ${requestedStrategyId} 尚未提供当前引擎支持的可执行规则`,409),{code:'STRATEGY_ADAPTER_REQUIRED'});
    const definition=assembled(input.strategy?.id),isPool=!!poolStrategy(input.strategy?.id);
    if(options.inputSnapshot&&(definition||isPool||!dailyStrategySpec(input.strategy?.id)))throw error('所选策略尚未接通模拟盘冻结日K输入',409);
    const current=options.inputSnapshot||(isPool?readPoolSnapshot(projectRoot,input.strategy.id):load(!!definition)),{snapshot,manifest}=current;
    if(options.inputSnapshot&&(manifest.dataSource!=='paper-daily'||!current.file||!snapshot.paperInput))throw error('模拟盘冻结输入身份无效',409);
    const prepared=definition?prepareAssembledConfig(input,definition):isPool?preparePoolConfig(input,snapshot):prepareCoreConfig({...input,universe:{id:snapshotUniverse(snapshot).id,...input.universe}}),audit=(definition?validateAssembledData(snapshot,prepared.config,definition):isPool?validatePoolData(snapshot,prepared.config):validateCoreData(snapshot,prepared.config)).audit,id=randomUUID(),directory=join(runs,id),jobPath=join(directory,'job.json');
    const files=['run-preview.mjs','core-data.mjs','core-engine.mjs','core-worker.mjs','core-service.mjs','account-engine.mjs','corporate-actions.mjs','metrics.mjs','contracts.mjs','../assets/fractional-shares.js','short-data.mjs','adapters/core-volume-price.mjs','adapters/kline-confirmation.mjs','adapters/index.mjs','kline-factors.mjs','adapters/data-access.mjs','spec.mjs','paper-input-contract.mjs',...(definition?['assembled-contract.mjs','assembled-data.mjs','assembled-engine.mjs','adapters/assembled-rank.mjs']:[]),...(isPool?['pool-strategies.mjs','ohlcv-strategies.mjs','ohlcv-strategies.json','pool-adapter.mjs','pool-data.mjs','pool-engine.mjs','pool-worker.mjs','market-rules.mjs']:[])];
    const codeHashes=Object.fromEntries(files.map(name=>[name,createHash('sha256').update(readFileSync(fileURLToPath(new URL(name,import.meta.url)))).digest('hex')]));
    let strategyFile=null,strategySnapshotSha256=null;
    if(definition){strategyFile=join(directory,'strategy-snapshot.json');atomic(strategyFile,definition);strategySnapshotSha256=createHash('sha256').update(readFileSync(strategyFile)).digest('hex');}
    const job={runId:id,status:'queued',createdAt:now().toISOString(),strategyId:prepared.config.strategy.id,config:prepared.config,configHash:prepared.configHash,snapshotId:manifest.snapshotId,dataSource:manifest.dataSource||'audited-core',codeHashes,...(definition?{strategySnapshotSha256,executionConfigHash:prepared.executionConfigHash,publishedDefinitionSha256:definition.poolEntry.definitionSha256}:{}),progress:{processed:0,total:audit.tradingDays}};atomic(jobPath,job);
    let worker;
    try{worker=workerFactory?workerFactory({id,config:prepared.config}):new Worker(new URL(isPool?'./pool-worker.mjs':'./core-worker.mjs',import.meta.url),{execArgv:[],workerData:{runId:id,config:prepared.config,snapshotId:manifest.snapshotId,snapshotFile:options.inputSnapshot?current.file:isPool?current.file:join(root,'snapshots',manifest.snapshotId,'data.json'),codeHashes,strategyFile,strategySnapshotSha256}});}
    catch(e){atomic(jobPath,{...job,status:'failed',error:e.message,finishedAt:now().toISOString()});throw error('原策略工作进程启动失败：'+e.message,500);}
    active={id,worker,preview:createRunPreview({runId:id})};atomic(jobPath,{...job,status:'running',startedAt:now().toISOString()});
    const finish=(status,extra={})=>{const saved=get(id);if(['succeeded','failed','cancelled','interrupted'].includes(saved.status))return;atomic(jobPath,{...saved,...extra,status,finishedAt:now().toISOString()});if(active?.id===id)active=null;};
    worker.on('message',event=>{if(active?.id!==id||active.stopping)return;try{
      if(event.type==='progress')atomic(jobPath,{...get(id),progress:active.preview.receive(event.progress)});
      else if(event.type==='result'){
        const report={...event.report,createdAt:job.createdAt,finishedAt:now().toISOString(),artifacts:['result.json','REPORT.md','fills.csv','orders.csv','daily.csv','corporate-actions.csv','corporate-actions.json',...(event.report.corporateActions?.fractionalAllocation?['fractional-allocations.json']:[]),'events.json','signals.json','data-audit.json','return.svg','drawdown.svg',...(definition?['strategy-snapshot.json']:[])]};
        atomic(jobPath,{...get(id),progress:{...get(id).progress,phase:'saving'}});
        saveArtifacts(directory,report);atomic(join(directory,'result.json'),report);saveReportView(directory,report);finish('succeeded',{checks:report.checks,progress:{phase:'completed',processed:report.observations,total:report.observations}});atomic(join(root,'latest-run.json'),{runId:id});
        if(onCompleted)atomic(jobPath,{...get(id),database:onCompleted(get(id),report)});
      }else if(event.type==='failure')finish('failed',{error:event.message,errorCode:event.code});
    }catch(e){finish('failed',{error:e.message});}});
    worker.on('error',e=>{if(active?.id===id&&!active.stopping)finish('failed',{error:e.message});});worker.on('exit',code=>{if(active?.id===id&&!active.stopping)finish('failed',{error:`原策略执行进程中断（${code}），未发布收益`});});
    return get(id);
  }
  async function cancel(id,{reason='用户取消，未发布部分结果',code}={}){
    const job=get(id);if(active?.id!==id)return job;const current=active;if(current.stopping)return current.stopping;
    atomic(join(runs,id,'job.json'),{...job,status:'cancelling'});
    current.stopping=Promise.resolve().then(()=>current.worker.terminate()).then(()=>{
      const result={...job,status:'cancelled',finishedAt:now().toISOString(),error:reason,...(code?{errorCode:code}:{})};
      atomic(join(runs,id,'job.json'),result);if(active===current)active=null;return result;
    }).catch(error=>{current.stopping=null;throw error;});
    return current.stopping;
  }
  return {spec,preflight,create,list,get:id=>{const job=get(id);return active?.id===id?active.preview.attach(job):job;},result,summary,resultFile,cancel,prepareConfig,activeRunId:()=>active?.id||null,isAssembled:id=>!!assembled(id)};
}
