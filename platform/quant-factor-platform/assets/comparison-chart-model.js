export const COMPARISON_CHART_GROUPS=[
  {id:'key',label:'核心指标',ids:['strategy_return','max_drawdown','trade_win_rate','profit_loss_ratio','sharpe','sortino']},
  {id:'return',label:'收益表现',ids:['strategy_return','strategy_annual_return','benchmark_return','excess_return','alpha','daily_excess_return']},
  {id:'risk',label:'风险与回撤',ids:['max_drawdown','excess_max_drawdown','strategy_volatility','benchmark_volatility','beta']},
  {id:'trade',label:'胜率与胜负次数',ids:['trade_win_rate','daily_win_rate','winning_trades','losing_trades']},
  {id:'ratio',label:'风险收益比',ids:['sharpe','sortino','excess_sharpe','information_ratio','profit_loss_ratio']},
  {id:'all',label:'全部数值指标',ids:null},
];
const palette=['#2474B5','#278F83','#AF689F','#C18025','#C56877','#526C91','#64834C','#CA6944','#7468B4','#8D7668'];
const directions={strategy_return:'越高，区间收益越大',strategy_annual_return:'年化外推，注意实际样本长度',max_drawdown:'越低，历史最大回撤越小',excess_max_drawdown:'越低，超额净值回撤越小',trade_win_rate:'已平仓持仓周期的盈利比例',daily_win_rate:'正收益交易日占比',profit_loss_ratio:'平均盈利金额 / 平均亏损金额绝对值',sharpe:'按波动衡量的风险调整收益',sortino:'按下行波动衡量的风险调整收益',excess_sharpe:'超额收益的风险调整表现',information_ratio:'主动收益相对跟踪误差',strategy_volatility:'策略年化波动幅度',benchmark_volatility:'基准年化波动幅度',beta:'市场敏感度，不单独判定优劣',winning_trades:'盈利的已平仓持仓周期数',losing_trades:'亏损的已平仓持仓周期数'};
export function formatComparisonValue(definition,value,{axis=false}={}){
  if(typeof value!=='number'||!Number.isFinite(value))return '--';
  if(definition.unit==='percent')return `${(value*100).toLocaleString('zh-CN',{minimumFractionDigits:axis?0:2,maximumFractionDigits:axis&&value!==0&&Math.abs(value)<.0001?4:2})}%`;
  return value.toLocaleString('zh-CN',{maximumFractionDigits:definition.unit==='count'?0:2});
}
export function comparisonChartModel(data,requestedPeriod){
  const source=Array.isArray(data?.rows)?data.rows:[],periods=[...new Set(source.map(row=>String(row.period)))];
  const period=periods.includes(requestedPeriod)?requestedPeriod:periods[0]??null;
  const identities=[...new Set(source.map(row=>row.id||row.runId))];
  const rows=source.filter(row=>String(row.period)===period).map((row,index)=>({...row,letter:String.fromCharCode(65+index),color:palette[identities.indexOf(row.id||row.runId)%palette.length]}));
  const definitions=(data?.metrics||[]).filter(def=>def.unit!=='date_interval');
  return {periods,period,rows,definitions};
}
export function comparisonMetricChart(definition,rows){
  const entries=rows.map(row=>{
    const value=row.metrics?.[definition.id],availability=row.metricAvailability?.[definition.id];
    const available=typeof value==='number'&&Number.isFinite(value)&&availability?.status!=='unavailable';
    return {row,value:available?value:null,available,label:formatComparisonValue(definition,available?value:null),reason:available?'':availability?.reason||'没有可计算的指标值'};
  });
  const valid=entries.filter(entry=>entry.available).map(entry=>entry.value);
  let low=Math.min(0,...valid),high=Math.max(0,...valid),span=high-low;
  if(!span){low=0;high=definition.unit==='percent'?.01:definition.unit==='count'?4:1;}
  else{if(low<0)low-=span*.18;if(high>0)high+=span*.18;}
  span=high-low;
  const finiteScale=Number.isFinite(span)&&span>0,zero=finiteScale?-low/span*100:50;
  const bars=entries.map(entry=>({...entry,bottom:entry.available&&finiteScale?(entry.value>=0?zero:(entry.value-low)/span*100):zero,
    height:entry.available&&finiteScale?Math.abs(entry.value)/span*100:0,negative:entry.available&&entry.value<0}));
  const ticks=Array.from({length:5},(_,index)=>({position:index*25,value:low+span*index/4}));
  return {definition,bars,ticks,zero,availableCount:valid.length,direction:directions[definition.id]||'按当前对比区间的实际指标展示',unit:definition.unit==='percent'?'百分比':definition.unit==='count'?'次数':'比率 / 系数'};
}
