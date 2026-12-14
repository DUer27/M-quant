// 只读核验策略输入；不创建服务、队列、Worker或账户回测。
import {mkdirSync,writeFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {poolStrategy} from '../platform/quant-factor-platform/backtest/pool-strategies.mjs';
import {readPoolSnapshot,poolDefaultConfig,validatePoolData} from '../platform/quant-factor-platform/backtest/pool-data.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const ids=process.argv.slice(2);
if(!ids.length)throw Error('请显式提供需核验的策略ID；本工具不运行回测');
const results=[];
for(const id of ids){
  try{
    const spec=poolStrategy(id);if(!spec)throw Error('未登记策略');
    const {manifest,snapshot}=readPoolSnapshot(root,id);
    const config=poolDefaultConfig(spec,{start:'2023-01-01',end:'2025-12-31'});
    const verified=validatePoolData(snapshot,config);
    const result={strategyId:id,status:'passed_input_validation',snapshotId:manifest.snapshotId,...verified.audit,
      factorDates:Object.keys(snapshot.factorSnapshots).length,backtestExecuted:false};
    results.push(result);console.log(JSON.stringify({strategyId:id,status:result.status,tradingDays:verified.dates.length,factorDates:result.factorDates}));
  }catch(error){const result={strategyId:id,status:'blocked',message:error.message,code:error.code,backtestExecuted:false};results.push(result);console.log(JSON.stringify(result));process.exitCode=1;}
}
const directory=join(root,'outputs/audits/three-year-data-fill-20261213/input-validation');mkdirSync(directory,{recursive:true});
for(const result of results){const file=join(directory,result.strategyId+'.json');writeFileSync(file+'.tmp',JSON.stringify(result,null,2));renameSync(file+'.tmp',file);}
