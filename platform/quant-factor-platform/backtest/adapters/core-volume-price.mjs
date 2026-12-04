import {FIRST_STRATEGY_SPEC,deepFreeze} from '../spec.mjs';
import {prepareBacktestConfig} from '../contracts.mjs';
import {timestamp,visibleAt,codesOf} from './data-access.mjs';
import {validateFactorAvailability} from '../factor-availability.mjs';

const fail=message=>Object.assign(Error(message),{code:'STRATEGY_ADAPTER_BLOCKED',status:409});
const dayAt=value=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(value));
export const CORE_PRICE_ADAPTER=deepFreeze({
  id:FIRST_STRATEGY_SPEC.id,version:'1.0.0',variant:FIRST_STRATEGY_SPEC.variant,status:'signal_adapter_ready',family:'market_daily',requiresFinancials:false,
  methods:['describe','initialize','onBar'],outputs:['rankedCandidates','rebalanceSignals'],targetWeights:'allocated_by_execution_engine',
  requiredFactors:Object.keys(FIRST_STRATEGY_SPEC.factorWeights),source:FIRST_STRATEGY_SPEC.source,
  execution:{signalTime:'after_close',fillTime:'next_open',settlement:'T+1'},
  note:'复用现有核心策略契约的门槛、权重和平均秩；只输出候选与调仓信号，不模拟成交，不计算收益。',
});
function percentileRanks(rows,factor){
  const sorted=rows.map(row=>({code:row.code,value:row.values[factor]})).sort((a,b)=>a.value-b.value||a.code.localeCompare(b.code));
  const ranks=new Map();for(let i=0;i<sorted.length;){let j=i+1;while(j<sorted.length&&sorted[j].value===sorted[i].value)j++;const rank=((i+1+j)/2)/sorted.length;for(let k=i;k<j;k++)ranks.set(sorted[k].code,rank);i=j;}return ranks;
}
export function createCorePriceAdapter({config={},dataAccess,strategySpec=FIRST_STRATEGY_SPEC,adapterSpec=CORE_PRICE_ADAPTER,selectCandidates,allowVerifiedUndefinedFactors=false}={}){
  const prepared=prepareBacktestConfig(config),settings=prepared.config;
  if(settings.strategy.id!==strategySpec.id||settings.strategy.variant!==strategySpec.variant)throw fail('策略配置与执行适配器不一致');
  if(typeof dataAccess?.getFactorsAsOf!=='function')throw fail('必须提供量价因子数据接口');
  let snapshotId=null;
  return {
    describe:()=>adapterSpec,
    initialize(context){if(typeof context?.dataSnapshotId!=='string'||!context.dataSnapshotId)throw fail('初始化必须固定本次数据快照');if(snapshotId&&snapshotId!==context.dataSnapshotId)throw fail('已初始化适配器不得切换数据快照');snapshotId=context.dataSnapshotId;return {status:'initialized',dataSnapshotId:snapshotId,configHash:prepared.configHash};},
    async onBar(context){
      if(!snapshotId)throw fail('请先初始化适配器');
      const asOf=timestamp(context?.asOf,'信号时间');
      if(context.phase!=='after_close'||dayAt(asOf)!==context.sessionDate)throw fail('仅在当前交易日收盘后生成信号');
      const close=timestamp(context.sessionClose,'本交易日收盘时间');if(dayAt(close)!==context.sessionDate||asOf<close)throw fail('当前时点尚未收盘，不能读取完整日线形成信号');
      if(context.sessionDate<settings.period.start||settings.period.end&&context.sessionDate>settings.period.end)throw fail('信号日期不在本次请求区间');
      if(!Number.isInteger(context.tradingDayIndex)||context.tradingDayIndex<0)throw fail('必须提供真实交易日历内的交易日序号');
      const nextOpen=timestamp(context.nextSessionOpen,'下一交易日开盘时间');
      if(nextOpen<=asOf||dayAt(nextOpen)<=context.sessionDate)throw fail('成交时点必须晚于信号且属于之后的交易日');
      const universe=context.universe;
      if(!universe||universe.id!==settings.universe.id||universe.membership!=='point_in_time'||universe.dataSnapshotId!==snapshotId||universe.sessionDate!==context.sessionDate)throw fail('股票池必须属于本次快照及当前交易日的历史成分');
      visibleAt(universe.availableAt,context.asOf,'历史成分');
      if(context.heldCodes!==undefined&&!Array.isArray(context.heldCodes))throw fail('已有持仓代码必须为数组');
      const members=codesOf(universe.codes),held=context.heldCodes?.length?codesOf(context.heldCodes):[];
      const memberSet=new Set(members);
      const base={strategyId:adapterSpec.id,adapterVersion:adapterSpec.version,variant:adapterSpec.variant,dataSnapshotId:snapshotId,configHash:prepared.configHash,asOf:context.asOf,executionNotBefore:context.nextSessionOpen,requiresExecutionEngine:true,targetWeights:null,orders:null,fills:null,dailyNav:null};
      if(context.tradingDayIndex%settings.portfolio.rebalanceEveryTradingDays!==0)return {...base,status:'not_due',rankedCandidates:[],rebalanceSignals:null};
      const snapshot=await dataAccess.getFactorsAsOf({strategyId:adapterSpec.id,variant:adapterSpec.variant,asOf:context.asOf,sessionDate:context.sessionDate,universeId:universe.id,codes:members,dataSnapshotId:snapshotId});
      if(!snapshot||snapshot.dataSnapshotId!==snapshotId||snapshot.variant!==adapterSpec.variant||snapshot.sessionDate!==context.sessionDate||snapshot.universeId!==universe.id||typeof snapshot.sourceVersion!=='string'||!snapshot.sourceVersion||!Array.isArray(snapshot.rows))throw fail('因子快照版本、策略口径、历史成分或数据日期不匹配');
      visibleAt(snapshot.asOf,context.asOf,'因子快照');
      const seen=new Set(),undefinedCodes=new Set();for(const row of snapshot.rows){
        if(!memberSet.has(row.code)||seen.has(row.code))throw fail('因子快照包含股票池外代码或重复代码');seen.add(row.code);
        visibleAt(row.dataAsOf,context.asOf,'因子数据');visibleAt(row.availableAt,context.asOf,'因子版本');
        visibleAt(row.availableAt,snapshot.asOf,'因子记录相对快照');
        if(dayAt(timestamp(row.dataAsOf))!==context.sessionDate||timestamp(row.dataAsOf)<close||timestamp(row.availableAt)<timestamp(row.dataAsOf))throw fail('因子日期过期、未覆盖当日收盘或可见时间早于数据时间');
        if(validateFactorAvailability(row,{allowUndefined:allowVerifiedUndefinedFactors,sessionDate:context.sessionDate,requiredFactors:adapterSpec.requiredFactors}))undefinedCodes.add(row.code);
      }
      if(seen.size!==members.length)throw fail('历史股票池存在缺失因子记录');
      if(selectCandidates&&undefinedCodes.size)throw fail('自定义选股器尚未声明原公式无定义值处理规则');
      const limits=strategySpec.entryThresholds;
      const eligible=selectCandidates?null:snapshot.rows.filter(({code,values:v})=>!undefinedCodes.has(code)&&v.trend_alignment>=limits.trend_alignment_min&&v.volume_price_confirmation>=limits.volume_price_confirmation_min&&v.crowding_risk<=limits.crowding_risk_max&&v.volume_price_divergence_risk<=limits.volume_price_divergence_risk_max&&v.trend_extension_risk<=limits.trend_extension_risk_max);
      const ranks=selectCandidates?null:new Map(adapterSpec.requiredFactors.map(factor=>[factor,percentileRanks(eligible,factor)]));
      const rankedCandidates=selectCandidates?selectCandidates(snapshot.rows):eligible.map(row=>({code:row.code,score:Object.entries(strategySpec.factorWeights).reduce((sum,[factor,weight])=>sum+Math.abs(weight)*(weight>=0?ranks.get(factor).get(row.code):1-ranks.get(factor).get(row.code)),0)})).sort((a,b)=>b.score-a.score||a.code.localeCompare(b.code));
      const selectedCodes=rankedCandidates.slice(0,Math.min(settings.portfolio.selectionCount,settings.portfolio.maxHoldings)).map(row=>row.code);
      return deepFreeze({...base,status:'signals_ready',factorVersion:snapshot.sourceVersion,rankedCandidates,rebalanceSignals:{selectedCodes,exitCodes:held.filter(code=>!selectedCodes.includes(code)).sort(),allocationPolicy:strategySpec.allocation,portfolioParameters:{...settings.portfolio},note:'候选与退出意图由账户引擎继续检查可交易状态、T+1、数量单位、现金和费用；信号不是成交。'}});
    },
  };
}
