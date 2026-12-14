// 对已启动的平台真实HTTP入口顺序提交；不生成行情、不改写输入快照。
import {readFileSync,mkdirSync,writeFileSync,renameSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {defaultFractionalPolicy} from '../platform/quant-factor-platform/assets/fractional-shares.js';
import {archiveBacktestResult} from '../platform/quant-factor-platform/assets/backtest-task-client.js';

const root=resolve(new URL('..',import.meta.url).pathname.replace(/^\/(\w:)/,'$1'));
const base=process.env.MQUANT_SMOKE_URL||'http://127.0.0.1:5555';
const output=join(root,'outputs/audits/three-year-integration-20261212');mkdirSync(output,{recursive:true});
const args=process.argv.slice(2);if(args.some(arg=>!['--full','--small','--inventory'].includes(arg)&&!/^--(?:strategy|rebalance|cancel-run|fractional)=/.test(arg)))throw Error('参数无效');
const policies=args.filter(arg=>arg.startsWith('--fractional=')).map(arg=>arg.slice('--fractional='.length));
if(policies.length>1||policies.some(value=>!['block','floor_with_audit'].includes(value)))throw Error('只允许指定一次 --fractional=block 或 --fractional=floor_with_audit');
const strategyId=args.find(arg=>arg.startsWith('--strategy='))?.slice(11),rebalance=args.find(arg=>arg.startsWith('--rebalance='))?.slice(12),cancelId=args.find(arg=>arg.startsWith('--cancel-run='))?.slice(13);
if(rebalance!==undefined&&(!/^\d+$/.test(rebalance)||Number(rebalance)<1||Number(rebalance)>252))throw Error('调仓间隔必须在1至252之间');
if(cancelId&&!/^[a-f0-9-]{36}$/.test(cancelId))throw Error('无效任务编号');
let cookie='';
const env={};for(const name of ['.env','.env.local'])try{for(const line of readFileSync(join(root,'platform/quant-factor-platform',name),'utf8').split(/\r?\n/)){const match=line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);if(match)env[match[1]]=match[2].trim().replace(/^['"]|['"]$/g,'');}}catch{}
async function request(path,{method='GET',body}={}){
  const response=await fetch(base+path,{method,headers:{'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(120000)});
  const setCookie=response.headers.get('set-cookie');if(setCookie)cookie=setCookie.split(';')[0];
  const value=await response.json();if(!response.ok)throw Object.assign(Error(value.error||response.statusText),{code:value.code||value.exception?.code,status:response.status});return value;
}
async function main(){
await request('/auth/login',{method:'POST',body:{key:process.env.MQUANT_ACCESS_KEY||env.MQUANT_ACCESS_KEY||'MQ2727'}});
if(cancelId){console.log(JSON.stringify(await request('/strategy-backtest-api/runs/'+cancelId+'/cancel',{method:'POST',body:{}})));return;}
const inventory=await request('/strategy-backtest-api/three-year-inputs');
writeFileSync(join(output,'inputs.json'),JSON.stringify(inventory,null,2));
console.log(JSON.stringify({phase:'inventory',ready:inventory.ready,total:inventory.total,allReady:inventory.allReady}));
if(args.includes('--inventory'))return;
const catalog=await request('/strategy-backtest-api/strategies'),spec=await request('/strategy-backtest-api/spec');
const selected=strategyId?catalog.strategies.filter(row=>row.id===strategyId):catalog.strategies;if(!selected.length)throw Error('策略不在当前策略池');
const phases=args.includes('--full')&&!args.includes('--small')?['full']:args.includes('--small')&&!args.includes('--full')?['small']:['small','full'];
const receipt={schema:'three-year-http-smoke.v1',base,startedAt:new Date().toISOString(),inventory,phases:[],results:[]};
const file=join(output,'smoke-'+phases.join('-')+(strategyId?'-'+strategyId:'')+(rebalance?'-rebalance'+rebalance:'')+(policies[0]?'-'+policies[0]:'')+'.json');
const save=()=>{const temporary=file+'.tmp';writeFileSync(temporary,JSON.stringify(receipt,null,2));renameSync(temporary,file);};
for(const phase of phases){
  receipt.phases.push(phase);
  for(const strategy of selected){
    const config=structuredClone(strategy.defaultConfig||spec.defaultConfig);
    config.strategy={...config.strategy,...strategy.defaultConfig?.strategy,id:strategy.id};
    config.period={start:phase==='small'?'2023-01-03':'2023-01-01',end:phase==='small'?'2023-01-06':'2025-12-31',endPolicy:'explicit'};
    config.corporateActions.fractionalSharePolicy=policies[0]??defaultFractionalPolicy(config.period);
    if(rebalance)config.portfolio.rebalanceEveryTradingDays=Number(rebalance);
    const row={phase,strategyId:strategy.id,requestedRange:config.period,fractionalSharePolicy:config.corporateActions.fractionalSharePolicy,universeId:config.universe.id,rebalanceEveryTradingDays:config.portfolio.rebalanceEveryTradingDays,startedAt:new Date().toISOString()};receipt.results.push(row);save();
    try{
      let job=await request('/strategy-backtest-api/runs',{method:'POST',body:config});row.runId=job.runId;row.engine=job.engine;save();
      let last='';while(['queued','running','cancelling'].includes(job.status)){
        await new Promise(resolve=>setTimeout(resolve,1000));job=await request('/strategy-backtest-api/runs/'+job.runId);
        const progress=job.status+':'+job.progress?.phase+':'+job.progress?.processed;
        if(progress!==last){last=progress;console.log(JSON.stringify({phase,strategyId:strategy.id,runId:job.runId,status:job.status,progress:job.progress}));}
      }
      Object.assign(row,{status:job.status,error:job.error,code:job.errorCode,database:job.database});
      if(job.status==='succeeded'){
        row.database=await archiveBacktestResult(job,body=>request('/strategy-backtest-api/database/save',{method:'POST',body}));
        const archived=await request('/strategy-backtest-api/database/runs/'+encodeURIComponent(row.database.id));
        if(archived.runId!==job.runId||archived.strategyId!==strategy.id||archived.engine!==job.engine||archived.universeId!==config.universe.id||archived.requestedStart!==config.period.start||archived.requestedEnd!==config.period.end)throw Error('结果数据库读回身份、类别或请求区间不符');
        if(archived.config?.corporateActions?.fractionalSharePolicy!==row.fractionalSharePolicy||archived.fractionalAllocation?.policy!==row.fractionalSharePolicy)throw Error('零碎送转股归档口径缺失或与提交值不一致');
        row.fractionalAllocation=archived.fractionalAllocation;
        row.archiveVerified=true;row.actualRange={start:archived.start,end:archived.end};row.observations=archived.observations;row.checks=archived.checks;
      }
    }catch(error){
      Object.assign(row,{status:row.runId?'verification_failed':'rejected',error:error.message,code:error.code});
      if(row.runId){const current=await request('/strategy-backtest-api/runs/'+row.runId);if(['queued','running','cancelling'].includes(current.status)){save();throw Error('状态未确认，保留仍在运行的任务并停止后续提交：'+row.runId);}}
    }
    row.finishedAt=new Date().toISOString();save();console.log(JSON.stringify(row));
  }
}
receipt.finishedAt=new Date().toISOString();receipt.succeeded=receipt.results.filter(row=>row.status==='succeeded'&&row.archiveVerified).length;
receipt.allPassed=receipt.results.every(row=>row.status==='succeeded'&&row.archiveVerified);save();
console.log(JSON.stringify({phase:'completed',file,total:receipt.results.length,succeeded:receipt.succeeded,allPassed:receipt.allPassed}));
if(!receipt.allPassed)process.exitCode=1;
}
await main();
