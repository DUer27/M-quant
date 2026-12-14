import {readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {DEFAULT_BACKTEST_CONFIG,dailyStrategySpec,DAILY_STRATEGY_SPECS} from './spec.mjs';
import {describeProjectAdapter} from './adapters/index.mjs';
import {poolStrategy,POOL_DEFERRED,POOL_STRATEGIES} from './pool-strategies.mjs';
import {isStrategyPoolEntry} from '../strategy-pool-policy.mjs';

const read=(path,fallback)=>{try{return JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));}catch{return fallback;}};
const fail=(message,status=400)=>Object.assign(Error(message),{status});
const dateValid=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
const defaultNeeds=['corporate_actions','trading_status','execution_engine'];
const needs={
  core_volume_price_trend_v1:['adjustment_factors','historical_universe',...defaultNeeds],
  capital_follow_v0:['historical_capital_flow',...defaultNeeds],
  money_flow_kline_confirmation_v0:['historical_capital_flow',...defaultNeeds],
  market_capital_regime_position:['historical_capital_flow','position_module_only'],
  jq_quality_profit_liquidity_v1:['point_in_time_financials','historical_universe',...defaultNeeds],
  akshare_regime_switch_contraction_mean_reversion_v1:['historical_universe','causal_market_state','component_factors',...defaultNeeds],
  huafu_emotion_weighted_kline:['historical_sentiment_coefficients',...defaultNeeds],
};
const descriptions={
  adjustment_factors:'本次检查的档案为不复权日线，原有核心策略历史脚本读取前复权价格；复权因子尚未联合验收，不能静默替换。',
  historical_universe:'历史成分及代码沿革未完成验收，不能使用最新成分回灌2009年以来的股票池。',
  corporate_actions:'分红送转等公司行动未联合验收，无法保证长期持仓和现金账本正确。',
  trading_status:'尚未取得目标股票池逐日完整的停牌、ST、涨跌停价格及交易单位证据，不能从OHLC推断全部可成交状态。',
  execution_engine:'数据回测尚未接通账户和撮合引擎；必须遵守收盘后信号、下一交易日开盘执行、T+1、数量单位、流动性与实际日期费用规则。',
  historical_capital_flow:'需要历史资金流字段；日线OHLCV不能替代原策略的资金信号。',
  point_in_time_financials:'需要当时已公告的财务数据及可见时间，本次检查的日线档案不包含这些字段。',
  causal_market_state:'需要截至决策日可见的市场状态及预热证据，禁止使用全样本分位读取未来行情。',
  component_factors:'需要原组件公式、分层路由、历史因子快照和输入指纹，旧组件收益曲线不能代替本次信号。',
  historical_sentiment_coefficients:'需要原策略的情绪系数历史与可见时点，当前日线档案不足。',
  position_module_only:'这是仓位模块，不是包含选股、买卖和账户规则的独立策略。',
  strategy_adapter:'该策略尚未注册本地执行适配器；已有定义或旧报告不能代替本次逐日执行。',
  assembled_history_snapshot:'组合策略信号适配已实现；尚未核验本次组合所需的历史因子、公式SHA-256、历史股票池和请求区间快照。',
  assembled_account_connection:'组合策略目前输出排序、选股及退出意图；尚未接入本策略的账户撮合任务、实际成交及绩效归档。',
};
export function createProjectStrategyCatalog({projectRoot,getLiveStrategies=()=>[],getDefinitions}={}){
  const runtime=join(projectRoot,'outputs/live-market-data/history-backfill');
  const definitions=()=>getDefinitions?getDefinitions():read(join(projectRoot,'platform/quant-factor-platform/data/strategy-definitions.json'),[]);
  function list(){
    const byId=new Map();
    const add=(row,origin)=>{
      if(!isStrategyPoolEntry(row)||typeof row.name!=='string')return;
      const previous=byId.get(row.id),sources=[...(previous?.sources||[]),origin];
      const generated=row.source?.module==='quant-engineer',adaptation=describeProjectAdapter(row.id,generated?{strategyDefinition:row}:{});
      byId.set(row.id,{id:row.id,name:row.name,kind:row.kind,status:row.status||previous?.status||'unknown',sources,
        implementation:row.kind==='python_strategy'?'backtest/python-engine.mjs：执行冻结Python源码':generated?(adaptation.localAdapterReady?'backtest/adapters/assembled-rank.mjs:createAssembledRankAdapter；待历史数据准入与账户接入':'量化工程开发师已确认策略快照；执行配置待补齐'):poolStrategy(row.id)?'backtest/pool-engine.mjs；原始规则：'+poolStrategy(row.id).source:row.id==='core_volume_price_trend_v1'?'backtest/adapters/core-volume-price.mjs:createCorePriceAdapter':row.id==='kline_assisted_confirmation'?'backtest/adapters/kline-confirmation.mjs:createKlineConfirmationAdapter':'项目内定义/信号路线，执行入口待逐项适配',
        adaptation,
        ...(row.poolEntry?{poolEntry:row.poolEntry,source:row.source}:{}),
        canConfigure:row.kind==='python_strategy'||!!dailyStrategySpec(row.id)||!!poolStrategy(row.id),canRunBacktest:false,
        ...(POOL_DEFERRED[row.id]?{executionReason:POOL_DEFERRED[row.id].reason}:{}),
        requirements:row.kind==='python_strategy'?['python_runtime','historical_universe','corporate_actions']:needs[row.id]||(generated&&adaptation.localAdapterReady?['adjustment_factors','historical_universe','assembled_history_snapshot','assembled_account_connection',...defaultNeeds.filter(key=>key!=='execution_engine')]:['strategy_adapter','historical_universe',...defaultNeeds])});
    };
    for(const row of getLiveStrategies()||[])add(row,'platform/quant-factor-platform/server.mjs:buildLiveStrategySignals');
    for(const row of definitions()||[])add(row,row.source?.module==='quant-engineer'?'platform/quant-factor-platform/data/quant-engineer/quant-engineer.sqlite:strategy_pool_entries':'platform/quant-factor-platform/data/strategy-definitions.json');
    for(const row of [...DAILY_STRATEGY_SPECS,...POOL_STRATEGIES])if(!byId.has(row.id))add({...row,status:'research_candidate'},row.source);
    return {strategies:[...byId.values()],scope:'daily_and_specialized_factor_snapshots',financialSupport:'point_in_time_snapshot_required',canRunBacktest:false,note:'已登记日线、财务和资金流策略的执行规则；各策略必须提供通过核验的真实历史输入。清单来自项目现有策略池与定义，不把旧报告当作本次回测结果。'};
  }
  function preflight(body){
    if(!body||typeof body.strategyId!=='string')throw fail('请选择项目内策略');
    if(Object.keys(body).some(key=>!['strategyId','start','end'].includes(key)))throw fail('准入检查只接受策略ID与日期，不能覆盖交易时序或数据门禁');
    const strategy=list().strategies.find(row=>row.id===body.strategyId);if(!strategy)throw fail('项目策略池中没有该策略',404);
    const summary=read(join(runtime,'coverage-summary.json'),null);
    const start=body.start??'2009-01-01',end=body.end??summary?.actual_end;
    if(!dateValid(start)||!dateValid(end)||start>end||start<'2009-01-01'||end>(summary?.actual_end||'2026-12-31'))throw fail('请使用已归档的有效区间，结束日不得晚于历史档案截止日');
    const blockers=strategy.requirements.map(code=>({code,message:descriptions[code]}));
    if(!summary)blockers.unshift({code:'missing_archive_audit',message:'未找到昨天历史档案的完成核验清单。'});
    else {
      if(summary.backtest_eligible!==true)blockers.unshift({code:'archive_not_eligible',message:`历史档案仍未放行正式回测；${summary.boundary_pending||0}个代码存在起止边界待核验。`});
      if(summary.integrity_errors)blockers.unshift({code:'archive_integrity',message:'档案核验报告存在文件完整性错误。'});
    }
    return {strategy,requestedRange:{start,end},archive:summary?{runId:summary.run_id,checkedAt:summary.checked_at,actualEnd:summary.actual_end,files:summary.verified_files,rows:summary.rows,backtestEligible:summary.backtest_eligible===true,rangeCoverageVerified:false,currentFileHashesVerified:false,evidence:'last_completed_archive_audit'}:null,
      archiveDirectory:'outputs/live-market-data/history-archive/daily/sina-none',
      codeFiles:{definitions:existsSync(join(projectRoot,'platform/quant-factor-platform/data/strategy-definitions.json')),historicalScriptFactory:existsSync(join(projectRoot,'platform/quant-factor-platform/server.mjs'))},
      signalTiming:'after_close',executionTiming:'next_open',canRunBacktest:false,decision:'blocked',blockers,
      metrics:null,trades:null,dailyNav:null,
      note:'本次实际执行策略定位和历史数据准入检查；未运行策略交易、未产生收益，未覆盖历史数据原有准入标记。'};
  }
  return {list,preflight};
}
