// 只读盘点输入，不创建服务、任务或工作线程，不执行三年回测。
import {mkdirSync,writeFileSync,renameSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {createProjectStrategyCatalog} from '../platform/quant-factor-platform/backtest/strategy-catalog.mjs';
import {inspectThreeYearInputs} from '../platform/quant-factor-platform/backtest/three-year-inputs.mjs';

const root=fileURLToPath(new URL('..',import.meta.url)),directory=join(root,'outputs/audits/three-year-readiness-20261213');
const catalog=createProjectStrategyCatalog({projectRoot:root});
let strategies=catalog.list().strategies,scope='local_definitions_and_registered_executors';
const args=process.argv.slice(2);if(args.some(arg=>!arg.startsWith('--url=')))throw Error('仅支持--url=平台地址；本工具不会提交回测');
const base=args.find(arg=>arg.startsWith('--url='))?.slice(6);
if(base){
  const env={};for(const name of ['.env','.env.local'])try{for(const line of readFileSync(join(root,'platform/quant-factor-platform',name),'utf8').split(/\r?\n/)){const match=line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);if(match)env[match[1]]=match[2].trim().replace(/^['"]|['"]$/g,'');}}catch{}
  const login=await fetch(new URL('/auth/login',base),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:process.env.MQUANT_ACCESS_KEY||env.MQUANT_ACCESS_KEY||'MQ2727'}),signal:AbortSignal.timeout(30000)});
  if(!login.ok)throw Error('平台身份验证失败，未取得完整策略池');
  const response=await fetch(new URL('/strategy-backtest-api/strategies',base),{headers:{Cookie:login.headers.get('set-cookie')?.split(';')[0]||''},signal:AbortSignal.timeout(30000)});
  if(!response.ok)throw Error('完整策略池读取失败');strategies=(await response.json()).strategies;scope='running_platform_catalog';
}
const report={...inspectThreeYearInputs(root,strategies),catalogScope:scope};
mkdirSync(directory,{recursive:true});const file=join(directory,'inputs.json');
writeFileSync(file+'.tmp',JSON.stringify(report,null,2));renameSync(file+'.tmp',file);
console.log(JSON.stringify({ready:report.ready,total:report.total,allReady:report.allReady,file,
  blockers:report.strategies.filter(row=>!row.ready).map(row=>({strategyId:row.strategyId,...row.blocker}))},null,2));
process.exitCode=report.allReady?0:1;
