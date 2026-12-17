// 本机离线验证。每个策略由独立进程复核完整三年输入，不运行账户。
import {spawnSync} from 'node:child_process';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {READY_14_IDS} from './three_year_ready14.mjs';
import {POOL_STRATEGIES} from '../platform/quant-factor-platform/backtest/pool-strategies.mjs';
const root=resolve(process.argv[2]||fileURLToPath(new URL('../',import.meta.url)));
const ids=READY_14_IDS.filter(id=>POOL_STRATEGIES.some(s=>s.id===id));
if(ids.length!==12)throw Error('策略快照名单不符');
const results=[];
for(const id of ids){
  const r=spawnSync(process.execPath,['--max-old-space-size=192','--max-semi-space-size=4',join(root,'tools/profile_three_year_input.mjs'),root,id],{
    windowsHide:true,encoding:'utf8',env:{...process.env,MQUANT_LOW_MEMORY:'1'}});
  if(r.status!==0)throw Error(id+' '+(r.stderr||r.error||'核验失败'));
  const row=JSON.parse(r.stdout);
  if(row.id!==id||row.tradingDays!==727||row.backtestExecuted!==false)throw Error('验证收据不符');
  results.push(row);
  console.error(id,Math.ceil(row.peakRssBytes/2**20)+' MiB');
}
console.log(JSON.stringify({results,peakRssBytes:Math.max(...results.map(s=>s.peakRssBytes)),backtestExecuted:false},null,2));
