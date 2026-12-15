import {strategyFinancials} from '../warehouse-finance.mjs';
import {randomUUID} from 'node:crypto';
import {accountSteps} from './account-engine.mjs';
import {coreFeeRules,CORE_WINDOW} from './core-data.mjs';
import {feesOnDate,historicalExecutionRule} from './market-rules.mjs';
import {pythonBundle,preparePythonConfig,pythonError,PYTHON_CONTRACT,PYTHON_CAPABILITIES} from './python-contract.mjs';
import {openPythonDataset,createPythonDataBroker} from './python-data.mjs';
import {createPythonSession} from './python-runtime/session.mjs';

export async function runPythonBacktest({projectRoot,definition,input={},identity={},onProgress=()=>{},openDataset=openPythonDataset,runtimeFactory=createPythonSession}={}){
  const bundle=pythonBundle(definition),prepared=preparePythonConfig(input,definition),config=prepared.config,runId=identity.runId||randomUUID();
  if(config.period.endPolicy!=='explicit')throw pythonError('Python 回测需要显式起止日期','DATA_RANGE_MISSING');
  const missing=(bundle.requirements?.capabilities||[]).filter(name=>!PYTHON_CAPABILITIES.includes(name));
  if(missing.length)throw pythonError('当前Python运行层尚不支持声明能力：'+missing.join('、'),'CAPABILITY_UNAVAILABLE');
  const historical=config.period.start>='2023-01-01'&&config.period.end<='2025-12-31';
  if(!historical&&!(config.period.start>=CORE_WINDOW.start&&config.period.end<=CORE_WINDOW.end))throw pythonError('请求日期尚无验收的交易费用及价格限制规则','EXECUTION_RULE_UNAVAILABLE');
  let dataset,session,decision=null,phase='loading';const initializationLogs=[];
  try{
    onProgress({phase:'loading_inputs',processed:0,total:0});dataset=await openDataset(projectRoot,config,onProgress);
    const financials=projectRoot?strategyFinancials(projectRoot):null;
    const broker=createPythonDataBroker(dataset,config,financials),security=code=>dataset.stocks[code].security;
    const remap=row=>({...row,security:security(row.code)});
    function portfolio(){
      if(!decision)return {cash:config.account.initialCash,available_cash:config.account.initialCash,total_value:config.account.initialCash,dividends_receivable:0,positions:{}};
      const value=decision.orderGateway.portfolio();
      value.positions=Object.fromEntries(Object.entries(value.positions).map(([code,row])=>[security(code),{...row,security:security(code),locked_amount:row.total_amount-row.sellable}]));return value;
    }
    const context=()=>({run_id:runId,strategy_id:definition.id,strategy_version:bundle.version,current_dt:decision?decision.date+'T18:30:00+08:00':null,session_date:decision?.date||null,phase,run_config:config,portfolio:portfolio()});
    const orderTypes={order:['amount','amount'],order_target:['target_amount','amount'],order_value:['value','value'],order_target_value:['target_value','value']};
    const onRpc=async(method,params={})=>{
      if(method==='log'){const entry={level:params.level||'info',message:String(params.message),fields:params.fields||{}};if(decision)decision.orderGateway.log(entry.level,entry.message,entry.fields);else initializationLogs.push(entry);return null;}
      if(phase!=='after_close')throw pythonError('模块加载或初始化阶段没有合法交易决策时点','CALLBACK_CONTEXT_INVALID');
      if(orderTypes[method]){
        const code=broker.resolve(params.security),[type,key]=orderTypes[method],value=params[key];
        const held=decision.orderGateway.portfolio().positions[code]?.quantity||0;
        const buys=type.startsWith('target_')?(type==='target_value'?value>held*dataset.data.bars[code]?.[decision.date]?.close:value>held):value>0;
        if(buys&&!broker.currentMembers().includes(code))return {order_id:null,status:'rejected',code:'SECURITY_NOT_IN_UNIVERSE',message:'当前历史股票池不可新买入该证券'};
        return decision.orderGateway.submit({code,type,value});
      }
      if(method==='cancel_order')return decision.orderGateway.cancel(params.order_id);
      if(method==='get_orders')return decision.orderGateway.orders().map(remap);
      if(method==='get_trades')return decision.orderGateway.trades().map(remap);
      return broker.call(method,params);
    };
    session=await runtimeFactory({runId,onRpc});
    const environment=await session.call('load',{runId,bundle});phase='initialize';await session.call('initialize',{context:context()});
    const rules=historical?day=>feesOnDate(day,config.costs):coreFeeRules(config);
    const strategy={id:definition.id,name:definition.name,version:bundle.version,variant:PYTHON_CONTRACT,symbols:Object.keys(dataset.stocks).sort(),boundary:'执行冻结Python源码；仅支持本次数据提供者实际具备的原价日线及API；未实现聚宽兼容层'};
    const runner=accountSteps({snapshot:dataset.snapshot,data:dataset.data,strategy,portfolio:config.portfolio,rules,executionRule:historical?historicalExecutionRule:undefined,
      config:{start:dataset.data.dates[0],end:dataset.data.dates.at(-1),initialCash:config.account.initialCash,corporateActions:config.corporateActions,statistics:config.statistics,directOrders:true},identity:{...identity,runId,snapshotId:dataset.snapshotId},onProgress});
    let step=runner.next(),callbacks=0;
    while(!step.done){
      decision=step.value;broker.setContext(decision);phase='after_close';
      for(const log of initializationLogs.splice(0))decision.orderGateway.log(log.level,log.message,{...log.fields,phase:'initialize'});
      await session.call('bar',{context:context(),data:broker.currentData()});callbacks++;step=runner.next();
    }
    const report=step.value;
    return {...report,config,configHash:prepared.configHash,adapterCallbacks:callbacks,actualRange:{...report.actualRange,requestedStart:config.period.start,requestedEnd:config.period.end},
      provenance:{...report.provenance,financialVersions:financials?.versions()||[],source:'strategy_execution',runtimeContract:PYTHON_CONTRACT,sourceSha256:bundle.sourceSha256,formulaSha256:bundle.sourceSha256,sourceFile:bundle.implementation.fileName,python:environment,isolationMode:session.mode||'remote',resourceLimits:session.limits,publishedDefinitionSha256:definition.poolEntry?.definitionSha256||null,availabilityModel:dataset.data.audit.limitations||["供应商历史原价日线收盘可见模型，非逐字段原始发布档案"],universe:'historical_'+config.universe.id}};
  }finally{try{if(session)await session.close();}finally{dataset?.close();}}
}
