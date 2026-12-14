import {defaultFractionalPolicy} from '../assets/fractional-shares.js';
import { CONTRACT_VERSION, DEFAULT_BACKTEST_CONFIG, FIRST_STRATEGY_SPEC, METRIC_DEFINITIONS, MODULE_INTERFACES, IMPLEMENTATION_PHASES, FRAMEWORK_PLAN, dailyStrategySpec } from './spec.mjs';
import { prepareBacktestConfig, createResultContract, canonicalJson } from './contracts.mjs';
import { createProjectStrategyCatalog } from './strategy-catalog.mjs';
import { describeStrategyAdapterContract } from './adapters/index.mjs';
import { createShortBacktestService } from './short-service.mjs';
import { createCoreBacktestService } from './core-service.mjs';
import { createLongBacktestService } from './long-service.mjs';
import {createProjectExecution} from './project-execution.mjs';
import {streamReportExport} from './report-view.mjs';
import { createResultsDatabase } from './results-database.mjs';
import { createResultsApi } from './results-api.mjs';
import {poolStrategy} from './pool-strategies.mjs';
import {readPoolSnapshot,preparePoolConfig} from './pool-data.mjs';
import {createLiveComparisonService,createLiveComparisonApi} from './live-comparison-service.mjs';
import {runtimeError} from './runtime-error.mjs';
import {createBacktestRunCoordinator} from './run-coordinator.mjs';
import {createPythonBacktestService} from './python-service.mjs';
import {inspectThreeYearInputs} from './three-year-inputs.mjs';
import {createBacktestBatchService} from './batch-service.mjs';
import {archiveBacktestResult} from '../assets/backtest-task-client.js';
import {createParallelProjectExecution} from './parallel-execution.mjs';
import {createPaperInputService} from './paper-input-service.mjs';
import {createGapAuditService} from './gap-audit-service.mjs';

export function createStrategyBacktestService({ sendJson, readJsonBody, projectRoot, getLiveStrategies, getDefinitions, workerFactories={},pythonSessionFactory,python:pythonExecutable=process.env.PYTHON||'python',paperAutoSync=null,batchConcurrency=process.env.MQUANT_BACKTEST_CONCURRENCY }) {
  const database=projectRoot?createResultsDatabase({projectRoot}):null;
  const completed=engine=>(job,report)=>{
    let archived;
    try{archived={status:'saved',...database.archive(engine,job,report)};}
    catch(error){console.error('回测结果待同步：',error.message);archived={status:'pending',error:error.message};}
    if(paperAutoSync)try{archived.paperSync=paperAutoSync.enqueue(engine,job);}catch(error){archived.paperSync={state:'failed',error:error.message};}
    return archived;
  };
  const catalog=projectRoot?createProjectStrategyCatalog({projectRoot,getLiveStrategies,getDefinitions}):null;
  const handleDatabase=createResultsApi({database,sendJson,readJsonBody,getStrategies:()=>catalog?.list().strategies||[]});
  const short=projectRoot?createShortBacktestService({projectRoot,onCompleted:completed('short'),workerFactory:workerFactories.short}):null;
  const core=projectRoot?createCoreBacktestService({projectRoot,onCompleted:completed('core'),getDefinitions,workerFactory:workerFactories.core}):null;
  const annual=projectRoot?createLongBacktestService({projectRoot,onCompleted:completed('annual'),workerFactory:workerFactories.annual}):null;
  const python=projectRoot?createPythonBacktestService({projectRoot,getDefinitions,onCompleted:completed('core'),workerFactory:workerFactories.python,sessionFactory:pythonSessionFactory}):null;
  const execution=core&&annual?createParallelProjectExecution({execution:createProjectExecution({core,annual,python}),createLane:()=>{
    const options={projectRoot,recoverInterrupted:false};
    return createProjectExecution({
      core:createCoreBacktestService({...options,onCompleted:completed('core'),getDefinitions,workerFactory:workerFactories.core}),
      annual:createLongBacktestService({...options,onCompleted:completed('annual'),workerFactory:workerFactories.annual}),
      python:createPythonBacktestService({...options,getDefinitions,onCompleted:completed('core'),workerFactory:workerFactories.python,sessionFactory:pythonSessionFactory}),
    });
  }}):null;
  const liveComparison=projectRoot?createLiveComparisonService({projectRoot,getStrategies:()=>catalog?.list().strategies||[],getDefinitions,workerFactory:workerFactories.comparison,pythonSessionFactory}):null;
  const paperInputs=projectRoot?createPaperInputService({projectRoot,python:pythonExecutable,workerFactory:workerFactories.paperInput}):null;
  const gapAudit=projectRoot?createGapAuditService({projectRoot,workerFactory:workerFactories.gapAudit}):null;
  const coordinator=createBacktestRunCoordinator();
  let batches=null;
  const requests=new Map();
  const start=(service,input,afterRunId,requestId,options={})=>{
    const launch=()=>coordinator.start({create:()=>service.create(input,options),get:id=>service.get(id),cancel:(id,options)=>service.cancel(id,options),afterRunId});
    if(requestId===undefined)return launch();
    if(typeof requestId!=='string'||!/^[A-Za-z0-9_.:-]{1,128}$/.test(requestId))throw Object.assign(Error('回测请求幂等键无效'),{status:400,code:'REQUEST_ID_INVALID'});
    const signature=canonicalJson({input,paperSnapshotId:options.inputSnapshot?.manifest?.snapshotId??null}),old=requests.get(requestId);
    if(old){if(old.service!==service||old.signature!==signature)throw Object.assign(Error('相同幂等键不能提交不同回测参数'),{status:409,code:'REQUEST_ID_CONFLICT'});return old.promise.then(job=>service.get(job.runId||job.id));}
    for(const [key,row]of requests)if(Date.now()-row.createdAt>3600000)requests.delete(key);
    if(requests.size>=256)requests.delete(requests.keys().next().value);
    const promise=launch();requests.set(requestId,{service,signature,promise,createdAt:Date.now()});promise.catch(()=>requests.delete(requestId));return promise;
  };
  function inputOptions(req){const source=req.headers['x-backtest-data-source'],snapshotId=req.headers['x-backtest-paper-snapshot'];if(!source&&!snapshotId)return {};if(source!=='paper-daily'||!snapshotId)throw Object.assign(Error('模拟盘回测必须同时指定来源和冻结快照ID'),{status:400});return {inputSnapshot:paperInputs.resolve(snapshotId)};}
  const cancel=(service,id)=>execution?.owns(id)?execution.cancel(id):coordinator.cancel(id,id=>service.cancel(id));
  if(execution)batches=createBacktestBatchService({projectRoot,concurrency:batchConcurrency,
    buildItems:input=>{
      if(!input||Object.keys(input).some(key=>!['strategyIds','config','maxConcurrency','inputSource'].includes(key))||!input.config?.period)throw Object.assign(Error('批量提交需提供共同参数和日期'),{status:400});
      const ids=input.strategyIds??catalog.list().strategies.map(row=>row.id);
      if(!Array.isArray(ids)||!ids.length||ids.length>200||new Set(ids).size!==ids.length)throw Object.assign(Error('批量策略列表为空、重复或超过200条'),{status:400});
      const registered=catalog.list().strategies,available=execution.spec().strategies;
      return ids.map(id=>{
        const strategy=registered.find(row=>row.id===id);if(!strategy)throw Object.assign(Error('策略不在当前策略池：'+id),{status:400});
        const own=available.find(row=>row.id===id)?.defaultConfig;
        const config=structuredClone(own||input.config);config.strategy={...(own?.strategy||{}),id};
        for(const key of ['period','account','costs','statistics','corporateActions'])if(input.config[key]!==undefined)config[key]=structuredClone(input.config[key]);
        // 只在创建新批次时确定共同口径，已保存批次恢复时沿用原配置。
        if(input.config.corporateActions?.fractionalSharePolicy===undefined){
          config.corporateActions={...config.corporateActions,fractionalSharePolicy:defaultFractionalPolicy(config.period)};
        }
        if(input.inputSource){
          config.universe=structuredClone(input.config.universe);config.benchmark=structuredClone(input.config.benchmark);
          paperInputs.validateConfig(config,input.inputSource.snapshotId);
        }
        return {strategyId:id,name:strategy.name,config,...(input.inputSource?{inputSource:input.inputSource}:{})};
      });
    },start:(config,item)=>execution.createConcurrent(config,item.inputSource?{inputSnapshot:paperInputs.resolve(item.inputSource.snapshotId)}:{}),
    get:id=>execution.get(id),cancel:id=>cancel(execution,id),
    archive:job=>archiveBacktestResult(job,body=>database.saveCompleted(body)),
  });
  const handleLiveComparison=createLiveComparisonApi({service:liveComparison,sendJson,readJsonBody,
    startRun:input=>start(liveComparison,input),cancelRun:id=>cancel(liveComparison,id)});
  database?.sync();
  return async function handleStrategyBacktestApi(req, res, pathname) {
    if (!pathname.startsWith('/strategy-backtest-api/')) return false;
    try {
      if(req.method==='POST'&&(req.headers['x-backtest-data-source']||req.headers['x-backtest-paper-snapshot'])&&!['/strategy-backtest-api/runs','/strategy-backtest-api/preflight','/strategy-backtest-api/batches'].includes(pathname))throw Object.assign(Error('此入口不支持模拟盘冻结输入，请使用项目策略回测入口'),{status:400});
      if(pathname==='/strategy-backtest-api/paper-sync'||pathname.startsWith('/strategy-backtest-api/paper-sync/')){
        if(!paperAutoSync){sendJson(res,{enabled:false,records:[],counts:{}});return true;}
        if(req.method==='GET'&&pathname==='/strategy-backtest-api/paper-sync'){sendJson(res,paperAutoSync.status());return true;}
        if(req.method==='POST'&&['/strategy-backtest-api/paper-sync/retry','/strategy-backtest-api/paper-sync/settings'].includes(pathname)){
          if(req.headers['sec-fetch-site']==='cross-site'||req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host){sendJson(res,{error:'只允许从本平台修改自动同步'},403);return true;}
          const input=await readJsonBody(req);sendJson(res,pathname.endsWith('/retry')?paperAutoSync.retry(input):paperAutoSync.setEnabled(input));return true;
        }
        sendJson(res,{error:'自动同步接口不存在'},404);return true;
      }
      if(pathname==='/strategy-backtest-api/gap-audit'||pathname.startsWith('/strategy-backtest-api/gap-audit/')){
        if(!gapAudit){sendJson(res,{error:'缺口审计尚未连接项目目录'},503);return true;}
        const params=new URL(req.url,'http://localhost').searchParams;
        if(new Set(params.keys()).size!==[...params.keys()].length)throw Object.assign(Error('审计参数不能重复'),{status:400});
        if(req.method==='GET'&&pathname==='/strategy-backtest-api/gap-audit'){if(params.size)throw Object.assign(Error('状态接口不接受参数'),{status:400});sendJson(res,gapAudit.summary());return true;}
        if(req.method==='GET'&&pathname==='/strategy-backtest-api/gap-audit/stocks'){sendJson(res,gapAudit.detail(Object.fromEntries(params)));return true;}
        if(req.method==='POST'&&pathname==='/strategy-backtest-api/gap-audit/run'){
          if(req.headers['sec-fetch-site']==='cross-site'||req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host){sendJson(res,{error:'只允许从本平台运行缺口审计'},403);return true;}
          if(params.size)throw Object.assign(Error('运行接口不接受查询参数'),{status:400});
          sendJson(res,gapAudit.start(await readJsonBody(req)),202);return true;
        }
        sendJson(res,{error:'缺口审计接口不存在'},404);return true;
      }
      if(pathname.startsWith('/strategy-backtest-api/paper-inputs/')){
        if(req.method==='POST'&&req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host){sendJson(res,{error:'只允许从本平台准备模拟盘回测输入'},403);return true;}
        if(req.method==='GET'&&pathname==='/strategy-backtest-api/paper-inputs/status'){sendJson(res,paperInputs.status());return true;}
        if(req.method==='GET'&&pathname==='/strategy-backtest-api/paper-inputs/archives'){
          const params=new URL(req.url,'http://localhost').searchParams;
          if(new Set(params.keys()).size!==[...params.keys()].length)throw Object.assign(Error('数据档案参数不能重复'),{status:400});
          sendJson(res,paperInputs.archives(Object.fromEntries(params)));return true;
        }
        const inputArchive=pathname.match(/^\/strategy-backtest-api\/paper-inputs\/archives\/([^/]+)$/);
        if(req.method==='GET'&&inputArchive){if(new URL(req.url,'http://localhost').search)throw Object.assign(Error('档案详情不接受路径或其他参数'),{status:400});sendJson(res,paperInputs.archive(inputArchive[1]));return true;}
        if(req.method==='GET'&&pathname==='/strategy-backtest-api/paper-inputs/readiness'){
          const params=new URL(req.url,'http://localhost').searchParams;
          if(new Set(params.keys()).size!==[...params.keys()].length)throw Object.assign(Error('数据检查参数不能重复'),{status:400});
          sendJson(res,await paperInputs.readiness(Object.fromEntries(params)));return true;
        }
        if(req.method==='POST'&&pathname==='/strategy-backtest-api/paper-inputs/prepare'){sendJson(res,paperInputs.prepare(await readJsonBody(req)),202);return true;}
        sendJson(res,{error:'模拟盘回测输入接口不存在'},404);return true;
      }
      if(pathname==='/strategy-backtest-api/batches'||pathname.startsWith('/strategy-backtest-api/batches/')){
        if(!batches){sendJson(res,{error:'尚未连接批量执行器'},503);return true;}
        if(req.method==='POST'&&req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host){sendJson(res,{error:'只允许从本平台管理批量任务'},403);return true;}
        if(req.method==='GET'&&pathname==='/strategy-backtest-api/batches'){sendJson(res,{batches:batches.list()});return true;}
        if(req.method==='POST'&&pathname==='/strategy-backtest-api/batches'){
          const input=await readJsonBody(req);if(!input||Object.keys(input).some(key=>!['strategyIds','config','maxConcurrency'].includes(key)))throw Object.assign(Error('批量提交仅接受策略、共同配置和并发上限'),{status:400});
          const options=inputOptions(req);if(options.inputSnapshot)input.inputSource={dataSource:'paper-daily',snapshotId:options.inputSnapshot.manifest.snapshotId};
          sendJson(res,batches.create(input),202);return true;
        }
        const match=pathname.match(/^\/strategy-backtest-api\/batches\/([a-f0-9-]{36})(?:\/(resume|cancel))?$/);
        if(match&&req.method==='GET'&&!match[2]){sendJson(res,batches.get(match[1]));return true;}
        if(match&&req.method==='POST'&&match[2]==='resume'){sendJson(res,batches.resume(match[1]),202);return true;}
        if(match&&req.method==='POST'&&match[2]==='cancel'){sendJson(res,await batches.cancel(match[1]));return true;}
        sendJson(res,{error:'批量任务接口不存在'},404);return true;
      }
      if(await handleLiveComparison(req,res,pathname))return true;
      if(await handleDatabase(req,res,pathname))return true;
      if(req.method==='GET'&&pathname==='/strategy-backtest-api/three-year-inputs'){sendJson(res,inspectThreeYearInputs(projectRoot,catalog?.list().strategies||[]));return true;}
      if(pathname.startsWith('/strategy-backtest-api/annual/')){
        if(!annual){sendJson(res,{error:'年度执行器尚未连接项目目录'},503);return true;}
        if(req.method==='POST'&&req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host){sendJson(res,{error:'只允许从本平台提交年度任务'},403);return true;}
        const route=pathname.slice('/strategy-backtest-api/annual/'.length);
        if(req.method==='GET'&&route==='spec'){sendJson(res,annual.spec());return true;}
        if(req.method==='POST'&&route==='prepare'){sendJson(res,annual.prepare(await readJsonBody(req)),202);return true;}
        if(req.method==='GET'&&route==='runs'){sendJson(res,{runs:annual.list()});return true;}
        if(req.method==='POST'&&route==='runs'){sendJson(res,await start(annual,await readJsonBody(req)),202);return true;}
        const match=route.match(/^runs\/([a-f0-9-]{36})(?:\/(result|summary|export|cancel))?$/);
        if(match&&req.method==='GET'&&!match[2]){sendJson(res,annual.get(match[1]));return true;}
        if(match&&req.method==='GET'&&match[2]==='result'){sendJson(res,annual.result(match[1]));return true;}
        if(match&&req.method==='GET'&&match[2]==='summary'){sendJson(res,annual.summary(match[1]));return true;}
        if(match&&req.method==='GET'&&match[2]==='export'){await streamReportExport(res,annual.resultFile(match[1]),match[1]);return true;}
        if(match&&req.method==='POST'&&match[2]==='cancel'){sendJson(res,await cancel(annual,match[1]));return true;}
        sendJson(res,{error:'年度任务接口不存在'},404);return true;
      }
      if(req.method==='GET'&&pathname==='/strategy-backtest-api/execution-status'){sendJson(res,execution?execution.spec():{canRun:false,reason:'尚未连接项目目录'});return true;}
      if(pathname==='/strategy-backtest-api/runs'||pathname.startsWith('/strategy-backtest-api/runs/')){
        if(!core){sendJson(res,{error:'尚未连接原策略执行器'},503);return true;}
        if(req.method==='POST'&&req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host){sendJson(res,{error:'只允许从本平台运行或取消策略'},403);return true;}
        if(req.method==='GET'&&pathname==='/strategy-backtest-api/runs'){sendJson(res,{runs:execution.list()});return true;}
        if(req.method==='POST'&&pathname==='/strategy-backtest-api/runs'){const config=await readJsonBody(req),options=inputOptions(req);if(options.inputSnapshot)paperInputs.validateConfig(config,req.headers['x-backtest-paper-snapshot']);sendJson(res,await start(execution,config,req.headers['x-backtest-previous-run'],req.headers['x-backtest-request-id'],options),202);return true;}
        const match=pathname.match(/^\/strategy-backtest-api\/runs\/([a-f0-9-]{36})(?:\/(result|summary|export|cancel))?$/);
        if(match&&req.method==='GET'&&!match[2]){sendJson(res,execution.get(match[1]));return true;}
        if(match&&req.method==='GET'&&match[2]==='result'){sendJson(res,execution.result(match[1]));return true;}
        if(match&&req.method==='GET'&&match[2]==='summary'){sendJson(res,execution.summary(match[1]));return true;}
        if(match&&req.method==='GET'&&match[2]==='export'){await streamReportExport(res,execution.resultFile(match[1]),match[1]);return true;}
        if(match&&req.method==='POST'&&match[2]==='cancel'){sendJson(res,await cancel(execution,match[1]));return true;}
        sendJson(res,{error:'原策略任务接口不存在'},404);return true;
      }
      if(req.method==='GET'&&pathname==='/strategy-backtest-api/adapter-contract'){
        sendJson(res,describeStrategyAdapterContract(core?.spec()));return true;
      }
      if(pathname.startsWith('/strategy-backtest-api/short/')){
        if(!short){sendJson(res,{error:'短区间执行器尚未连接项目目录'},503);return true;}
        if(req.method==='POST'&&req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host){sendJson(res,{error:'只允许从本平台运行或取消回测'},403);return true;}
        const route=pathname.slice('/strategy-backtest-api/short/'.length);
        if(req.method==='GET'&&route==='spec'){sendJson(res,short.spec());return true;}
        if(req.method==='GET'&&route==='runs'){sendJson(res,{runs:short.list()});return true;}
        if(req.method==='POST'&&route==='runs'){sendJson(res,await start(short,await readJsonBody(req)),202);return true;}
        const match=route.match(/^runs\/([a-f0-9-]{36})(?:\/(result|summary|export|cancel))?$/);
        if(match&&req.method==='GET'&&!match[2]){sendJson(res,short.get(match[1]));return true;}
        if(match&&req.method==='GET'&&match[2]==='result'){sendJson(res,short.result(match[1]));return true;}
        if(match&&req.method==='POST'&&match[2]==='cancel'){sendJson(res,await cancel(short,match[1]));return true;}
        sendJson(res,{error:'短区间接口不存在'},404);return true;
      }
      if(req.method==='GET'&&pathname==='/strategy-backtest-api/strategies'){
        const list=catalog?catalog.list():{strategies:[],canRunBacktest:false};const status=execution?.spec();
        list.canRunBacktest=!!status?.strategies?.some(strategy=>strategy.canRunBacktest);
        list.strategies=list.strategies.map(row=>{const execution=status?.strategies?.find(strategy=>strategy.id===row.id);return execution?{...row,canConfigure:execution.canConfigure??true,canRunBacktest:execution.canRunBacktest,availableRange:execution.availableRange,availableRanges:execution.availableRanges||[],defaultConfig:execution.defaultConfig,lockedStrategyRules:!!execution.lockedStrategyRules,executionReason:execution.reason,executionBoundary:execution.audit?.limitations||[],adaptation:{...row.adaptation,canRunBacktest:execution.canRunBacktest,stage:execution.requiresRuntimeAudit?'runtime_audit_required':execution.canRunBacktest?'execution_connected':'awaiting_data',statusLabel:execution.requiresRuntimeAudit?'运行时核对隔离环境、依赖和实际输入；不提前生成结果':execution.canRunBacktest?'本策略规则与共用账户引擎已接通，已核验当前输入区间':execution.reason}}:row;});
        sendJson(res,list);return true;
      }
      if(req.method==='POST'&&pathname==='/strategy-backtest-api/preflight'){
        if(req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host){sendJson(res,{error:'只允许从本平台检查策略数据'},403);return true;}
        if(!catalog){sendJson(res,{error:'项目策略池尚未连接'},503);return true;}
        const body=await readJsonBody(req);if(req.headers['x-backtest-data-source']||req.headers['x-backtest-paper-snapshot']){inputOptions(req);sendJson(res,paperInputs.preflight(body,req.headers['x-backtest-paper-snapshot']));return true;}sendJson(res,python?.has(body.strategyId)?python.preflight(body):execution?.usesLongData({period:{start:body.start}})?execution.preflight(body):core&&(dailyStrategySpec(body.strategyId)||poolStrategy(body.strategyId)||core.isAssembled(body.strategyId))?core.preflight(body):catalog.preflight(Object.fromEntries(Object.entries(body).filter(([key])=>key!=='universeId'))));return true;
      }
      if (req.method === 'GET' && pathname === '/strategy-backtest-api/spec') {
        const executionState=execution?.spec();
        sendJson(res, {
          contractVersion: CONTRACT_VERSION, completedStage: 1, canRunBacktest:!!executionState?.canRun,execution:executionState?{availableRange:executionState.availableRange,strategyIds:executionState.strategies.filter(strategy=>strategy.canRunBacktest).map(strategy=>strategy.id),scope:executionState.scope}:null,
          canInspectStrategies:!!catalog,canCheckHistoryData:!!catalog,
          canCalculateMetrics: false, resultSource: 'strategy_execution_only',
          workMode: 'framework_first',
          frameworkPlan: FRAMEWORK_PLAN,
          defaultConfig:executionState?.canRun?executionState.defaults:DEFAULT_BACKTEST_CONFIG, metrics: METRIC_DEFINITIONS,
          firstStrategy: FIRST_STRATEGY_SPEC,
          moduleInterfaces: MODULE_INTERFACES, phases: IMPLEMENTATION_PHASES,
        });
        return true;
      }
      if (req.method === 'POST' && pathname === '/strategy-backtest-api/validate-config') {
        const config = await readJsonBody(req);
        const prepared=((python?.has(config.strategy?.id)||execution?.usesLongData(config))?execution.prepare(config):null)??(core?.isAssembled(config.strategy?.id)?core.prepareConfig(config):poolStrategy(config.strategy?.id)?preparePoolConfig(config,readPoolSnapshot(projectRoot,config.strategy.id).snapshot):prepareBacktestConfig(config));
        sendJson(res, { valid: true, ...prepared, canRunBacktest: false });
        return true;
      }
      if (req.method === 'GET' && pathname === '/strategy-backtest-api/result-contract') {
        sendJson(res, createResultContract());
        return true;
      }
      sendJson(res, { error: '当前仅提供回测规范与参数校验。策略选择、区间执行和结果展示将与回测程序一起接通。' }, 404);
    } catch (error) {
      if(res.headersSent){res.destroy(error);return true;}
      const exception=runtimeError(error,{projectRoot,code:'BACKTEST_EXECUTION_FAILED'});
      sendJson(res, { valid: false, error: exception.message, exception, ...(typeof error.code==='string'?{code:error.code}:{}) }, error.status || (error instanceof SyntaxError ? 400 : 500));
    }
    return true;
  };
}
