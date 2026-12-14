import {CORE_PRICE_ADAPTER,createCorePriceAdapter} from './core-volume-price.mjs';
import {KLINE_ADAPTER,createKlineConfirmationAdapter} from './kline-confirmation.mjs';
import {DATA_ACCESS_CONTRACT} from './data-access.mjs';
import {poolStrategy,POOL_DEFERRED} from '../pool-strategies.mjs';
import {createPoolStrategyAdapter} from '../pool-adapter.mjs';
import {assessAssembledExecution} from '../assembled-contract.mjs';
import {createAssembledRankAdapter} from './assembled-rank.mjs';
import {describePythonStrategy} from '../python-contract.mjs';
const families={
  core_volume_price_trend_v1:['market_daily','日线量价'],
  kline_assisted_confirmation:['market_daily','日线量价'],
  csi500_low_crowding_reversal_index_enhancement_v0:['market_daily','日线量价'],
  csi500_low_crowding_reversal_index_enhancement_v1:['market_daily','日线量价'],
  csi500_low_crowding_reversal_index_enhancement_v2:['market_daily','日线量价'],
  csi500_low_crowding_reversal_index_enhancement_v2_1:['market_daily','日线量价'],
  jq_quality_profit_liquidity_v1:['financial','财报与基本面'],
  capital_follow_v0:['capital_flow','资金流'],
  money_flow_kline_confirmation_v0:['capital_flow','资金流'],
  market_capital_regime_position:['position_overlay','资金仓位模块'],
  huafu_emotion_weighted_kline:['sentiment','情绪与量价'],
  akshare_index_enhancement_volume_confirmation_v0:['factor_research','日线因子研究'],
};
export function describeProjectAdapter(id,{strategyDefinition}={}){
  if(strategyDefinition?.kind==='python_strategy')return describePythonStrategy(strategyDefinition);
  if(strategyDefinition?.kind==='assembled_strategy'||strategyDefinition?.source?.module==='quant-engineer'){
    const readiness=assessAssembledExecution(strategyDefinition);
    return {...readiness,family:'generated_strategy',familyLabel:'工程师生成策略',requiresFinancials:readiness.configReady?false:null,statusLabel:readiness.label,outputs:readiness.localAdapterReady?['rankedCandidates','rebalanceSignals']:[]};
  }
  if(poolStrategy(id))return {family:families[id]?.[0]||'market_daily',familyLabel:families[id]?.[1]||'策略池量价路线',requiresFinancials:id==='jq_quality_profit_liquidity_v1',localAdapterReady:true,stage:'awaiting_strategy_snapshot',statusLabel:'原规则执行已接入，需本策略冻结输入通过核验',outputs:['rankedCandidates','selectedCodes'],canRunBacktest:false};
  if(POOL_DEFERRED[id])return {family:families[id]?.[0]||'unclassified',familyLabel:families[id]?.[1]||'待完善路线',requiresFinancials:id==='jq_quality_profit_liquidity_v1',localAdapterReady:false,stage:id==='jq_quality_profit_liquidity_v1'?'deferred_financial':POOL_DEFERRED[id].stage,statusLabel:POOL_DEFERRED[id].reason,outputs:[],canRunBacktest:false};
  const [family,familyLabel]=families[id]||['unclassified','待声明数据类型'];
  const adapter=id===CORE_PRICE_ADAPTER.id?CORE_PRICE_ADAPTER:id===KLINE_ADAPTER.id?KLINE_ADAPTER:null;
  const ready=!!adapter;
  const pendingReason=id.startsWith('csi500_')?'需要对应中证500逐日历史成分、专属因子和持仓规则；当前短期快照是沪深300':id==='huafu_emotion_weighted_kline'?'该定义为部分规则；完整240日情绪加权K线路线可选择K线辅助确认策略':'具体策略适配待完成';
  return {family,familyLabel,requiresFinancials:family==='unclassified'?null:family==='financial',
    localAdapterReady:ready,stage:ready?'signal_adapter_ready':family==='financial'?'deferred_financial':'pending_strategy_rules',
    statusLabel:ready?'信号适配已实现；交易引擎待接通':family==='financial'?'首版暂缓；财报接口已预留':pendingReason,
    outputs:ready?adapter.outputs:[],canRunBacktest:false};
}
export function createProjectStrategyAdapter(id,options={}){
  if(options.strategyDefinition?.kind==='python_strategy')throw Object.assign(Error('Python源码策略请经共用Python任务执行层运行'),{code:'PYTHON_TASK_REQUIRED',status:409});
  if(options.strategyDefinition?.kind==='assembled_strategy'||options.strategyDefinition?.source?.module==='quant-engineer')return createAssembledRankAdapter({...options,strategyId:id});
  if(poolStrategy(id))return createPoolStrategyAdapter({strategyId:id,...options});
  if(id===CORE_PRICE_ADAPTER.id)return createCorePriceAdapter(options);
  if(id===KLINE_ADAPTER.id)return createKlineConfirmationAdapter(options);
  const description=describeProjectAdapter(id);
  throw Object.assign(Error(description.family==='financial'?'财报型策略已保留，首版暂不创建财报策略适配器':'该策略具体适配规则尚未实现，不套用其他策略'),{code:'ADAPTER_NOT_IMPLEMENTED',status:409});
}
export function describeStrategyAdapterContract(execution={}){return {version:'1.1.0',scope:'market_daily_first',methods:['describe','initialize','onBar'],firstAdapter:CORE_PRICE_ADAPTER,dataAccess:DATA_ACCESS_CONTRACT,executionScope:'project_strategy_pool',executionEngineImplemented:true,marketDataProviderImplemented:true,marketDataProviderConnected:!!execution.canRun,canRunBacktest:!!execution.canRun,availableRange:execution.canRun?execution.availableRange:null};}
