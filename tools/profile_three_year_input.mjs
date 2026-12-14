// 单独进程只读核验一份策略快照，避免前一个样本的内存高水位影响本次测量。
import {readPoolSnapshot,poolDefaultConfig,validatePoolData} from '../platform/quant-factor-platform/backtest/pool-data.mjs';
import {poolStrategy} from '../platform/quant-factor-platform/backtest/pool-strategies.mjs';
import {THREE_YEAR_RANGE} from '../platform/quant-factor-platform/backtest/three-year-inputs.mjs';
import {statSync} from 'node:fs';

const [root,id]=process.argv.slice(2);
const spec=poolStrategy(id);
if(!spec)throw Error('未登记策略');
const {snapshot,manifest,file}=readPoolSnapshot(root,id);
const data=validatePoolData(snapshot,poolDefaultConfig(spec,THREE_YEAR_RANGE));
if(data.dates.length!==727||data.dates[0]!=='2023-01-03'||data.dates.at(-1)!=='2025-12-31')throw Error('三年日期覆盖不完整');
console.log(JSON.stringify({
  id,snapshotId:manifest.snapshotId,bytes:statSync(file).size,tradingDays:data.dates.length,
  peakRssBytes:process.resourceUsage().maxRSS*1024,heapUsedBytes:process.memoryUsage().heapUsed,
  scope:'single_input_validation',backtestExecuted:false
}));
