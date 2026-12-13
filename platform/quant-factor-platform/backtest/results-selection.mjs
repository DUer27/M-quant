import {strategySelectionName} from '../assets/strategy-labels.js';
import {isStrategyPoolEntry} from '../strategy-pool-policy.mjs';

const fail=(message,status=400)=>Object.assign(Error(message),{status});

export function buildResultsStrategyPool(projectStrategies=[],archivedStrategies=[]){
  const pool=new Map();
  for(const strategy of projectStrategies){
    if(!isStrategyPoolEntry(strategy)||typeof strategy.name!=='string')continue;
    pool.set(strategy.id,{id:strategy.id,name:strategy.name,displayName:strategySelectionName(strategy.name),category:'project',runs:0,runsByEngine:{},registered:true});
  }
  for(const strategy of archivedStrategies){
    if(!isStrategyPoolEntry(strategy))continue;
    const current=pool.get(strategy.id)||{id:strategy.id,name:strategy.name,displayName:strategySelectionName(strategy.name),category:strategy.engine==='short'?'validation':'project',runs:0,runsByEngine:{},registered:false};
    current.runs+=strategy.runs;current.runsByEngine[strategy.engine]=(current.runsByEngine[strategy.engine]||0)+strategy.runs;pool.set(strategy.id,current);
  }
  return [...pool.values()];
}

export function compareResultsSelection({database,pool,input}){
  if(!input||typeof input!=='object'||Array.isArray(input))throw fail('对比参数必须为对象');
  const {ids=[],strategyIds=[],engine='project',startYear,endYear,groupBy='year'}=input;
  if(!Array.isArray(ids)||!Array.isArray(strategyIds)||ids.length+strategyIds.length<1||ids.length+strategyIds.length>10||new Set(ids).size!==ids.length||new Set(strategyIds).size!==strategyIds.length)throw fail('请选择1—10个不重复的策略或历史运行');
  if(strategyIds.some(id=>typeof id!=='string'||!pool.some(strategy=>strategy.id===id)))throw fail('策略池中未找到所选策略',404);
  if(groupBy==='same_period'&&!input.referenceId&&!ids[0])throw fail('请先选择已保存的参照回测，确定相同的回测区间');
  const explicit=ids.map(id=>database.detail(id)),reference=groupBy==='same_period'?database.periodIdentity(input.referenceId||ids[0]):null;
  const resolved=new Set(),explicitStrategies=new Set(explicit.map(row=>row.strategyId)),unavailable=[];
  for(const row of explicit){
    if(reference&&database.periodIdentity(row.id).signature!==reference.signature)unavailable.push({strategyId:row.strategyId,name:row.strategyName,displayName:strategySelectionName(row.strategyName),status:'period_mismatch',reason:`指定运行${row.runId.slice(0,8)}与参照回测的请求区间、实际交易日期或净值基点不同，未纳入同区间业绩。`});
    else resolved.add(row.id);
  }
  for(const strategyId of strategyIds){
    if(explicitStrategies.has(strategyId))continue;
    const strategy=pool.find(s=>s.id===strategyId),record=reference?database.findSamePeriod({referenceId:reference.referenceId,strategyId,engine}):database.list({strategyId,engine,startYear,endYear,limit:1}).runs[0];
    if(record)resolved.add(record.id);
    else unavailable.push({strategyId,name:strategy.name,displayName:strategy.displayName,status:'no_backtest',
      reason:strategy.runs?(reference?'没有与参照回测完全相同区间和交易日期的已保存结果，请按该区间实际回测并保存。':'当前类别或年份筛选下没有成功回测记录。'):'尚未完成可归档的实际回测，暂无可比较指标。'});
  }
  const result=database.compare({...input,groupBy:reference?'full':groupBy,ids:[...resolved]},{allowEmpty:true});
  return {...result,groupBy,reference,unavailable,selectionNote:reference?'同区间对比仅接纳请求起止日、实际全部交易日期和净值基点均一致的已保存回测；参数和费用差异另行提示。':'按策略勾选时使用当前筛选下最新一次成功回测；勾选具体历史运行时优先使用指定记录。'};
}
