// 在待检查机器上执行。只读现有输入，数据库写入测试只使用独立临时目录。
import {availableParallelism,freemem,totalmem} from 'node:os';
import {accessSync,constants,existsSync,mkdtempSync,readFileSync,rmSync,statfsSync,writeFileSync} from 'node:fs';
import {constants as bufferLimits} from 'node:buffer';
import {dirname,join,resolve,posix} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {parseArgs} from 'node:util';
import {getHeapStatistics} from 'node:v8';
import {DatabaseSync} from 'node:sqlite';
import {POOL_STRATEGIES} from '../platform/quant-factor-platform/backtest/pool-strategies.mjs';
import {DAILY_STRATEGY_SPECS} from '../platform/quant-factor-platform/backtest/spec.mjs';
import {inspectThreeYearInputs} from '../platform/quant-factor-platform/backtest/three-year-inputs.mjs';
import {READY_13_IDS,EXCLUDED_3_IDS} from './three_year_ready13.mjs';

const MiB=2**20,GiB=2**30;
const tools=dirname(fileURLToPath(import.meta.url));
const registered=[...DAILY_STRATEGY_SPECS,...POOL_STRATEGIES];
const read=file=>readFileSync(file,'utf8').trim();
const json=file=>JSON.parse(read(file).replace(/^\uFEFF/,''));
const number=text=>/^\d+$/.test(text)?Number(text):null;

// cgroup v2 的父级也可能限制 systemd 服务。只读取容量信息。
export function groupBudget(group,readValue=read){
  if(!group.startsWith('/')||group.split('/').includes('..'))throw Error('无效的 cgroup 路径');
  let memory=null,cpus=null;
  const min=(a,b)=>a===null?b:Math.min(a,b);
  for(let path=group;path!=='/';path=posix.dirname(path)){
    const load=key=>{try{return readValue('/sys/fs/cgroup'+path+'/'+key);}catch{return '';}};
    const current=number(load('memory.current'));
    for(const key of ['memory.max','memory.high']){
      const limit=number(load(key));
      if(current!==null&&limit!==null)memory=min(memory,Math.max(0,limit-current));
    }
    const [quota,period]=load('cpu.max').split(' ').map(number);
    if(quota&&period)cpus=min(cpus,Math.max(1,Math.floor(quota/period)));
    const mask=load('cpuset.cpus.effective');
    if(/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(mask)){
      const count=mask.split(',').reduce((n,r)=>{const [a,b=a]=r.split('-').map(Number);return n+b-a+1;},0);
      cpus=min(cpus,count);
    }
  }
  return {memory,cpus};
}

export function estimateCapacity({sizes,annualCount,available,cores,heapLimit,diskFree,transferBytes=0,concurrency}){
  const jobs=annualCount+sizes.length;
  if(!Number.isInteger(concurrency)||concurrency<1||concurrency>200)throw Error('并发数须为 1 至 200 的整数');
  if(!jobs||![...sizes.filter(n=>n!==null),available,heapLimit,diskFree,transferBytes].every(n=>Number.isSafeInteger(n)&&n>=0))
    throw Error('无效的资源或快照大小');
  // 本机三个样本只读预检峰值 RSS 为文件大小的 4.84–5.59 倍。
  // 主线程另计上一个缓存快照和下一个预检。年度 SQLite 不按整库加载。
  const largest=Math.max(0,...sizes);
  const provisional=sizes.includes(null);
  const mainBytes=512*MiB+8*largest;
  const workerBytes=[...sizes.map(n=>6*(n??largest)+256*MiB),...Array(annualCount).fill(1.25*GiB)].sort((a,b)=>b-a);
  const need=n=>workerBytes.slice(0,n).reduce((sum,b)=>sum+b,mainBytes);
  const proposed=Math.min(jobs,concurrency);
  const heapRisk=heapLimit<5*largest+256*MiB;
  const stringRisk=largest>bufferLimits.MAX_STRING_LENGTH;
  let slots=0;
  if(!heapRisk&&!stringRisk&&(!provisional||largest>0)){
    while(slots<Math.min(cores,jobs)&&need(slots+1)<=available)slots++;
  }
  // 预估传入的归档、解包暂存、每条报告及 SQLite/WAL 余量。
  const diskNeededBytes=2*transferBytes+jobs*256*MiB+GiB;
  const blockers=[];
  if(heapRisk)blockers.push('NODE_HEAP_BUDGET');
  if(provisional&&!largest)blockers.push('NO_INPUT_SIZE_SAMPLE');
  if(stringRisk)blockers.push('JSON_STRING_LIMIT_RISK');
  if(diskNeededBytes>diskFree)blockers.push('DISK_BUDGET');
  if(need(proposed)>available)blockers.push('MEMORY_BUDGET');
  if(proposed>cores)blockers.push('CPU_BUDGET');
  return {estimateOnly:true,provisional,largestSnapshotBytes:largest,mainBytes,workerBytes,proposed,
    proposedBytes:need(proposed),singleJobBytes:need(1),allJobsBytes:need(jobs),diskNeededBytes,
    recommendedSlots:diskNeededBytes>diskFree?0:slots,blockers};
}

function checkWal(directory){
  accessSync(directory,constants.R_OK|constants.W_OK);
  const temp=mkdtempSync(join(directory,'.mquant-probe-'));
  let db;
  try{
    db=new DatabaseSync(join(temp,'probe.sqlite'));
    if(db.prepare('PRAGMA journal_mode=WAL').get().journal_mode!=='wal')throw Error('不支持 WAL');
    db.exec('CREATE TABLE probe(value INTEGER);INSERT INTO probe VALUES(1)');
    if(db.prepare('PRAGMA integrity_check').get().integrity_check!=='ok')throw Error('SQLite 完整性检查失败');
    return db.prepare('SELECT sqlite_version() version').get().version;
  }finally{db?.close();rmSync(temp,{recursive:true,force:true,maxRetries:3});}
}

function command(program,args,timeout=10000){
  return spawnSync(program,args,{windowsHide:true,encoding:'utf8',timeout,maxBuffer:4*MiB,env:{...process.env,PYTHONUTF8:'1'}});
}
function machine(output,systemd){
  const stats=statfsSync(output);
  const host={platform:process.platform,node:process.version,heapLimit:getHeapStatistics().heap_size_limit,
    cores:availableParallelism(),totalBytes:totalmem(),available:freemem(),diskFree:stats.bavail*stats.bsize};
  if(process.platform==='linux'){
    const kb=read('/proc/meminfo').match(/^MemAvailable:\s*(\d+) kB/m)?.[1];
    if(kb)host.available=Number(kb)*1024;
    let group=read('/proc/self/cgroup').match(/^0::(.+)$/m)?.[1];
    if(systemd){
      const info=command('systemctl',['show','mquant.service','-p','ControlGroup','-p','ActiveState']);
      group=info.stdout?.match(/^ControlGroup=(\/.+)$/m)?.[1];
      if(info.status!==0||!group||!/^ActiveState=active$/m.test(info.stdout))throw Error('未确认 mquant.service 的活动资源组');
      if(!existsSync('/sys/fs/cgroup'+group+'/memory.current'))throw Error('无法核对服务的 cgroup v2 内存限额');
    }
    if(group){
      host.group=groupBudget(group);
      host.available=Math.min(host.available,host.group.memory??Infinity);
      host.cores=Math.min(host.cores,host.group.cpus??Infinity);
    }
  }else if(systemd)throw Error('--systemd 仅用于 Linux 目标机');
  return host;
}

// 名单来自固定批次，不能按当天恰好有文件的策略凑足 13 条。
export function inspectResourceInputs(inventory,actual,ready13=false){
  const blockers=[];
  if(!inventory.base||inventory.errors.length||inventory.missingShared.length)blockers.push('INPUT_FILES');
  const selected=ready13?READY_13_IDS:registered.map(s=>s.id);
  const annual=DAILY_STRATEGY_SPECS.filter(s=>selected.includes(s.id));
  const pools=POOL_STRATEGIES.filter(s=>selected.includes(s.id));
  const missing=new Set(inventory.missing);
  if(ready13){
    const ids=[...selected,...EXCLUDED_3_IDS];
    if(selected.length!==13||EXCLUDED_3_IDS.length!==3||new Set(ids).size!==16||
        registered.length!==16||ids.some(id=>registered.filter(s=>s.id===id).length!==1)||
        annual.length!==2||pools.length!==11||inventory.total!==16||actual.total!==16||
        actual.strategies.length!==16||ids.some(id=>actual.strategies.filter(s=>s.strategyId===id).length!==1)||
        inventory.missing.some(id=>!ids.includes(id)))blockers.push('STRATEGY_ROSTER');
    for(const id of selected){
      const row=actual.strategies.find(r=>r.strategyId===id);
      const sid=annual.some(s=>s.id===id)?inventory.base?.sha256:inventory.pools[id];
      if(!row?.ready||!sid||row.snapshotId!==sid)missing.add(id);
    }
    if(selected.some(id=>missing.has(id)))blockers.push('INPUT_COVERAGE');
  }else if(!inventory.complete||!actual.allReady)blockers.push('INPUT_COVERAGE');
  const sizes=pools.map(({id})=>{
    const sid=inventory.pools[id];
    if(!sid)return null;
    if(actual.strategies.find(row=>row.strategyId===id)?.snapshotId!==sid)throw Error('检查期间输入发生变化 '+id);
    return inventory.files['outputs/pool-backtest/inputs/'+id+'/'+sid+'.json'].bytes;
  });
  const input=ready13?{mode:'ready-13',strategyIds:selected,excludedStrategyIds:EXCLUDED_3_IDS,
    total:selected.length,ready:selected.filter(id=>!missing.has(id)).length,missing:selected.filter(id=>missing.has(id)),
    fullPool:{total:actual.total,ready:inventory.ready,missing:inventory.missing}}:
    {total:actual.total,ready:actual.ready,missing:inventory.missing};
  return {blockers,sizes,annualCount:annual.length,
    input:{...input,errors:inventory.errors,missingShared:inventory.missingShared,baseSha256:inventory.base?.sha256}};
}

export function checkResources(options={}){
  const root=resolve(options.root??join(tools,'..')),output=join(root,'outputs');
  const python=process.env.PYTHON||(process.platform==='win32'?'python':'python3');
  const inventoryRun=command(python,['-B',join(tools,'three_year_transfer.py'),'inventory','--root',root],600000);
  if(inventoryRun.status!==0)throw Error('无法执行 Python 输入核验。'+(inventoryRun.error?.message||inventoryRun.stderr?.slice(-350)));
  const inventory=JSON.parse(inventoryRun.stdout);
  const actual=inspectThreeYearInputs(root,registered);
  const {input,blockers,annualCount,sizes}=inspectResourceInputs(inventory,actual,options['ready-13']===true);
  const wal={};
  for(const dir of ['backtest-batches','backtest-database','core-backtest','long-backtest']){
    const dest=join(output,dir);
    wal[dir]=checkWal(existsSync(dest)?dest:output);
  }
  const plan=options.plan?json(options.plan):null;
  if(plan&&(!Number.isSafeInteger(plan.transferBytes)||plan.transferBytes<0||!Array.isArray(plan.conflicts)))throw Error('迁移计划缺少有效字节数或冲突清单');
  if(plan&&(!plan.baseMatched||plan.conflicts.length))blockers.push('TRANSFER_CONFLICT');
  if(plan?.simulated)blockers.push('SIMULATED_PLAN');
  const host=machine(output,options.systemd);
  const concurrency=Number(options.concurrency??process.env.MQUANT_BACKTEST_CONCURRENCY??(annualCount+sizes.length));
  const budget=estimateCapacity({...host,annualCount,sizes,concurrency,transferBytes:plan?.transferBytes});
  const docker=command('docker',['image','inspect','--format','{{.Id}}',process.env.MQUANT_PYTHON_IMAGE||'python:3.12-slim']);
  const pythonImageAvailable=docker.status===0;
  if(options['require-python']&&!pythonImageAvailable)blockers.push('PYTHON_DOCKER_IMAGE');
  blockers.push(...budget.blockers);
  return {schema:'mquant-resource-preflight.v1',checkedAt:new Date().toISOString(),scope:options.systemd?'mquant.service':'current_process',
    host,wal,pythonImageAvailable,pythonRequired:Boolean(options['require-python']),
    input,
    transfer:plan?{simulated:plan.simulated,bytes:plan.transferBytes}:null,
    budget,blockers,passed:!blockers.length,backtestExecuted:false,configurationChanged:false};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{
    const {values}=parseArgs({options:{root:{type:'string'},out:{type:'string'},plan:{type:'string'},
      concurrency:{type:'string'},systemd:{type:'boolean'},'require-python':{type:'boolean'},'ready-13':{type:'boolean'}}});
    const result=checkResources(values),text=JSON.stringify(result,null,2)+'\n';
    if(values.out)writeFileSync(values.out,text,{flag:'wx'});
    process.stdout.write(text);
    if(!result.passed)process.exitCode=2;
  }catch(error){console.error('资源检查失败，'+error.message);process.exitCode=1;}
}
