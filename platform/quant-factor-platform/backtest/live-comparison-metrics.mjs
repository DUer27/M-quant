import {createHash} from 'node:crypto';
import {calculateBacktestMetrics} from './metrics.mjs';
import {METRIC_DEFINITIONS} from './spec.mjs';
import {comparisonRuntimeError} from './live-comparison-error.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const livePeriodIdentity=report=>hash([report.actualRange.requestedStart??report.config.period.start,report.actualRange.requestedEnd??report.config.period.end,report.initial.date,report.daily.map(row=>row.date)]);

/** 本次新执行的报告直接计算对比指标；没有数据库或文件写入。 */
export function buildLiveComparison(reports,{start,end,groupBy='full',unavailable=[],comparisonId,createdAt}={}){
  const rows=[],warnings=[],accepted=[];let signature=null;
  for(const report of reports){
    try{
    if(report.status!=='succeeded'||!report.daily?.length)throw Object.assign(Error('策略没有返回成功的逐日执行结果'),{code:'INVALID_EXECUTION_RESULT'});
    const reportSignature=livePeriodIdentity(report),reportRows=[];
    if(signature&&reportSignature!==signature)throw Object.assign(Error('本次实际交易日期或净值基点与其他策略不同'),{code:'PERIOD_MISMATCH'});
    const daily=report.daily,config=report.config,periodKey=date=>groupBy==='year'?date.slice(0,4):groupBy==='month'?date.slice(0,7):groupBy==='decade'?String(Math.floor(Number(date.slice(0,4))/10)*10)+'年代':'全区间';
    const reportHash=hash({config,initial:report.initial,daily,metrics:report.metrics,checks:report.checks});
    let first=0;
    for(let i=1;i<=daily.length;i++)if(i===daily.length||periodKey(daily[i].date)!==periodKey(daily[first].date)){
      const initial=first?daily[first-1]:report.initial,slice=daily.slice(first,i),period=periodKey(daily[first].date);
      const closedPositions=report.closedPositions.filter(position=>position.exitDate>=slice[0].date&&position.exitDate<=slice.at(-1).date);
      const measured=calculateBacktestMetrics({initial,daily:slice,closedPositions,frequency:'1d'},config.statistics);
      const partial=groupBy==='year'?(start>period+'-01-01'||end<period+'-12-31'):groupBy==='month'?(start>period+'-01'||end<new Date(Date.UTC(Number(period.slice(0,4)),Number(period.slice(5,7)),0)).toISOString().slice(0,10)):groupBy==='decade'?(start>period.slice(0,4)+'-01-01'||end<String(Number(period.slice(0,4))+9)+'-12-31'):false;
      reportRows.push({id:'live:'+report.runId,runId:report.runId,strategyId:report.strategy.id,strategyName:report.strategy.name,strategyVersion:report.strategy.version,variant:report.strategy.variant,
        engine:'live',engineLabel:'本次实时重算',period,partial,start:slice[0].date,end:slice.at(-1).date,baseDate:initial.date,observations:slice.length,
        requestedStart:start,requestedEnd:end,initialCash:config.account.initialCash,currency:config.account.currency,universeId:config.universe.id,benchmarkId:config.benchmark.id,benchmarkType:config.benchmark.returnType,
        snapshotId:report.provenance.snapshotId,configHash:report.configHash,reportHash,metrics:measured.metrics,metricAvailability:measured.metricAvailability,
        fractionalAllocation:report.provenance.fractionalAllocation||report.corporateActions?.fractionalAllocation,
        evidence:{signals:report.signals.length,fills:report.fills.length,firstSignal:report.signals[0]?.date??null,firstFill:report.fills[0]?.date??null,checks:report.checks,createdAt:report.createdAt,finishedAt:report.finishedAt},
        provenance:{boundary:report.provenance.boundary,executionModel:report.provenance.executionModel,availabilityModel:report.provenance.availabilityModel,...(report.provenance.dataValidation?{dataValidation:report.provenance.dataValidation}:{})},config});
      first=i;
    }
    signature??=reportSignature;accepted.push(report);rows.push(...reportRows);
    }catch(error){const exception=comparisonRuntimeError(error,'COMPARISON_METRICS_FAILED');unavailable.push({strategyId:report?.strategy?.id,displayName:report?.strategy?.name||'未命名策略',status:exception.code,reason:exception.message,exception});}
  }
  if(new Set(accepted.map(r=>r.config.universe.id+':'+r.config.benchmark.id)).size>1)warnings.push('所选策略采用各自原定股票池或基准，已逐项列明，不能仅凭超额收益横向排序。');
  if(new Set(accepted.map(r=>JSON.stringify([r.config.costs,r.config.corporateActions,r.config.statistics]))).size>1)warnings.push('所选策略的费用、红利或统计参数不同，请结合明细判断可比性。');
  if(rows.some(row=>row.observations<252))warnings.push('少于252个交易日的年化指标为公式外推。');
  return {comparisonId,createdAt,computedAt:new Date().toISOString(),source:'fresh_strategy_execution',persisted:false,groupBy,rows,unavailable,warnings,metrics:METRIC_DEFINITIONS,
    selectionNote:'每条有效结果均由本次新任务逐日执行生成；统一请求区间和资金，保留各策略原规则。',
    note:'实时表示现在重新计算历史回测，不代表实时行情；数据源及覆盖日期见明细。结果仅供当前页面展示，不写入回测库或报告文件。'};
}
