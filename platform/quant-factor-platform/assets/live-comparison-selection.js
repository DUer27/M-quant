export function comparisonEligibility(strategy,{start,end}={}){
  if(!strategy.canRunBacktest||!strategy.defaultConfig)return {enabled:false,reason:strategy.reason||'缺少可执行规则或所需历史数据'};
  if(!strategy.availableRange)return {enabled:false,reason:'缺少已核验的数据覆盖区间'};
  if(!start||!end||start>end)return {enabled:false,reason:'请先填写有效的共同开始和结束日期'};
  if(start<strategy.availableRange.start||end>strategy.availableRange.end)return {enabled:false,reason:`所选区间缺数据；可用${strategy.availableRange.start}至${strategy.availableRange.end}`};
  return {enabled:true,reason:`数据可用 ${strategy.availableRange.start}至${strategy.availableRange.end}；本次点击后重新计算`};
}
