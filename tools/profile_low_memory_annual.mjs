// 单进程只读核验 727 日输入。禁用验证缓存，避免复用既有凭证或写入项目。
import {resolve} from 'node:path';
import {getHeapStatistics} from 'node:v8';
import {prepareLongConfig,openLongDataset,auditLongData} from '../platform/quant-factor-platform/backtest/long-data.mjs';
import {FIRST_STRATEGY_SPEC,KLINE_STRATEGY_SPEC} from '../platform/quant-factor-platform/backtest/spec.mjs';
import {adjustKlineHistory} from '../platform/quant-factor-platform/backtest/kline-factors.mjs';

const [root='.',kind='core',universeId='all_a']=process.argv.slice(2);
if(!['core','kline'].includes(kind)||!['all_a','csi300'].includes(universeId)||process.env.MQUANT_LOW_MEMORY!=='1')
  throw Error('使用 MQUANT_LOW_MEMORY=1 node tools/profile_low_memory_annual.mjs 项目目录 core|kline all_a|csi300');
const started=Date.now(),spec=kind==='core'?FIRST_STRATEGY_SPEC:KLINE_STRATEGY_SPEC;
const config=prepareLongConfig({strategy:{id:spec.id,version:'v1',variant:spec.variant},
  universe:{id:universeId,minListedTradingDays:kind==='core'?126:121}}).config;
const samples=[];
function sample(stage){
  samples.push({stage,elapsedMs:Date.now()-started,peakRssBytes:process.resourceUsage().maxRSS*1024,...process.memoryUsage()});
}
sample('start');
const dataset=openLongDataset(resolve(root),{validationCache:false,includeFactors:kind==='core',
  strategyId:spec.id,universeId,period:config.period});
try{
  const {store,manifest}=dataset;
  sample('loaded');
  const data=auditLongData(store,config,{factorMode:kind==='core'?'snapshot':'computed',
    onProgress:p=>{if(p.processed%200===0)sample(p.stage+'-'+p.processed);}});
  if(data.dates.length!==727||data.audit.validation.integrity!=='full')throw Error('三年校验不完整');
  sample('validated');
  let warmupSymbols=0;
  if(kind==='kline'){
    const seen=new Set();
    for(const date of data.dates)for(const code of data.universes[date]){
      if(seen.has(code))continue;
      seen.add(code);
      const stock=store.stocks[code],raw=store.loadHistoryWindow(code,date,store.calendar.length).reverse();
      const expected=store.calendar.filter(day=>day>=stock.ipoDate&&day<=date&&(!stock.outDate||day<stock.outDate));
      if(raw.length<121||raw.length!==expected.length||raw.some((bar,i)=>bar.date!==expected[i]||bar.code!==code))
        throw Error(code+' '+date+' K线预热缺失');
      adjustKlineHistory(raw.map(bar=>({...bar,code:stock.security})),stock,date,code,{allowUnknownSTBefore:data.dates[0]});
    }
    warmupSymbols=seen.size;
    sample('first_eligible_history_checked');
  }
  const {tradingDays,barRows,factorRows,originalUndefinedRows,validation}=data.audit;
  console.log(JSON.stringify({strategyId:spec.id,universeId,snapshotId:manifest.snapshotId,tradingDays,barRows,factorRows,
    originalUndefinedRows,validation,warmupSymbols,scope:'annual_input_audit_only',backtestExecuted:false,
    node:process.version,heapLimit:getHeapStatistics().heap_size_limit,peakRssBytes:process.resourceUsage().maxRSS*1024,
    elapsedMs:Date.now()-started,samples},null,2));
}finally{dataset.close();}
