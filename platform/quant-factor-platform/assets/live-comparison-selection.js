export function comparisonEligibility(strategy){
  if(!strategy?.id)return {enabled:false,reason:'缺少策略标识'};
  return {enabled:true,reason:'未运行；点击后独立执行，异常当场显示'};
}
