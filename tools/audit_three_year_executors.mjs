// 仅真实输入的只读核验和执行路由检查；不创建任务、不调用账户回测、不启动Worker。
import {mkdirSync,writeFileSync,renameSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {openLongDataset,prepareLongConfig,auditLongData} from '../platform/quant-factor-platform/backtest/long-data.mjs';
import {adjustKlineHistory,KLINE_FORMULA_SHA256} from '../platform/quant-factor-platform/backtest/kline-factors.mjs';
import {FIRST_STRATEGY_SPEC,KLINE_STRATEGY_SPEC} from '../platform/quant-factor-platform/backtest/spec.mjs';
import {POOL_STRATEGIES} from '../platform/quant-factor-platform/backtest/pool-strategies.mjs';
import {poolDefaultConfig,readPoolSnapshot,validatePoolData} from '../platform/quant-factor-platform/backtest/pool-data.mjs';

const root=fileURLToPath(new URL('..',import.meta.url)),directory=join(root,'outputs/audits/three-year-executors-20261213'),annual=[],pools=[];
mkdirSync(directory,{recursive:true});
const save=(name,value)=>{const file=join(directory,name);writeFileSync(file+'.tmp',JSON.stringify(value,null,2));renameSync(file+'.tmp',file);};
const progress=value=>console.log(JSON.stringify(value));
function checkKlineHistory(store,data){
  const firstBySymbol=new Map();for(const day of data.dates)for(const code of data.universes[day])if(!firstBySymbol.has(code))firstBySymbol.set(code,day);
  let processed=0,minHistory=Infinity;
  for(const [code,date] of firstBySymbol){
    const stock=store.stocks[code],raw=store.loadHistoryWindow(code,date,store.calendar.length).reverse();
    const expected=store.calendar.filter(day=>day>=stock.ipoDate&&day<=date&&(!stock.outDate||day<stock.outDate));
    if(raw.length<121||raw.length!==expected.length||raw.some((bar,i)=>bar.date!==expected[i]||bar.code!==code))throw Error(code+' '+date+' K线预热缺失');
    adjustKlineHistory(raw.map(bar=>({...bar,code:stock.security})),stock,date,code,{allowUnknownSTBefore:data.dates[0]});
    minHistory=Math.min(minHistory,raw.length);if(++processed%500===0)progress({phase:'kline_warmup_audit',universe:store.meta.universe.id,processed,total:firstBySymbol.size});
  }
  return {symbols:firstBySymbol.size,minHistory,formulaSha256:KLINE_FORMULA_SHA256,scope:'first_eligible_history_per_symbol_plus_complete_requested_market_dates',factorScoresComputed:false};
}

for(const [spec,universeId] of [[FIRST_STRATEGY_SPEC,'all_a'],[KLINE_STRATEGY_SPEC,'all_a'],[KLINE_STRATEGY_SPEC,'csi300']]){
  const config=prepareLongConfig({strategy:{id:spec.id,version:'v1',variant:spec.variant},universe:{id:universeId,minListedTradingDays:spec===FIRST_STRATEGY_SPEC?126:121}}).config;
  let dataset;try{
    progress({phase:'starting_readonly_annual_audit',strategyId:spec.id,universeId});
    dataset=openLongDataset(root,{strategyId:spec.id,universeId,period:config.period,includeFactors:spec===FIRST_STRATEGY_SPEC,onProgress:progress});
    const data=auditLongData(dataset.store,config,{factorMode:spec===FIRST_STRATEGY_SPEC?'snapshot':'computed',onProgress:progress});
    const audit=spec===KLINE_STRATEGY_SPEC?{...data.audit,factorMode:'runtime_computed',formula:{formulaSha256:KLINE_FORMULA_SHA256,source:spec.source,sourceScriptSha256:spec.sourceScriptSha256,window:240,minPeriods:120}}:data.audit;
    const result={strategyId:spec.id,universeId,executor:'long-worker.mjs',status:'passed_readonly_input_audit',snapshotId:dataset.manifest.snapshotId,requestedRange:config.period,
      universeBinding:dataset.store.universeBinding,audit,...(spec===KLINE_STRATEGY_SPEC?{warmup:checkKlineHistory(dataset.store,data)}:{}),backtestExecuted:false};
    annual.push(result);save(spec.id+'-'+universeId+'.json',result);
  }catch(error){const result={strategyId:spec.id,universeId,status:'blocked',code:error.code,message:error.message,backtestExecuted:false};annual.push(result);save(spec.id+'-'+universeId+'.json',result);}
  finally{dataset?.close();}
  progress({phase:'annual_audit_completed',...Object.fromEntries(Object.entries(annual.at(-1)).filter(([key])=>['strategyId','universeId','status','message'].includes(key)))});
}
for(const spec of POOL_STRATEGIES){
  try{const {snapshot,manifest}=readPoolSnapshot(root,spec.id),config=poolDefaultConfig(spec,{start:'2023-01-01',end:'2025-12-31'}),data=validatePoolData(snapshot,config);
    pools.push({strategyId:spec.id,executor:'pool-worker.mjs',status:'passed_readonly_input_audit',snapshotId:manifest.snapshotId,tradingDays:data.dates.length,backtestExecuted:false});
  }catch(error){pools.push({strategyId:spec.id,executor:'pool-worker.mjs',status:'blocked_missing_input',code:error.code,message:error.message,backtestExecuted:false});}
  progress({phase:'pool_readonly_audit',...pools.at(-1)});
}
const report={checkedAt:new Date().toISOString(),scope:'items_2_and_3',registeredStrategies:2+POOL_STRATEGIES.length,annual,pools,
  remainingDataBlockers:pools.filter(row=>row.status!=='passed_readonly_input_audit'),backtestExecuted:false,workersStarted:0,serverDeploymentExecuted:false};
save('validation.json',report);progress({phase:'completed',registeredStrategies:report.registeredStrategies,annualPassed:annual.filter(row=>row.status==='passed_readonly_input_audit').length,poolPassed:pools.filter(row=>row.status==='passed_readonly_input_audit').length,remainingDataBlockers:report.remainingDataBlockers.length});
if(annual.some(row=>row.status!=='passed_readonly_input_audit'))process.exitCode=1;
