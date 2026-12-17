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
import {READY_14_IDS,EXCLUDED_2_IDS,ORIGINAL_16_IDS,LOW_MEMORY_MIN_HEAP_BYTES} from './three_year_ready14.mjs';

const MiB=2**20,GiB=2**30;
const tools=dirname(fileURLToPath(import.meta.url));
// three_year_transfer.py 的 inventory 固定核验原 16 条，研究版另行盘点。
const registered=[...DAILY_STRATEGY_SPECS,...POOL_STRATEGIES].filter(s=>ORIGINAL_16_IDS.includes(s.id));
const read=file=>readFileSync(file,'utf8').trim();
const json=file=>JSON.parse(read(file).replace(/^\uFEFF/,''));
const number=text=>/^\d+$/.test(text)?Number(text):null;

// cgroup v2 的父级也可能限制 systemd 服务。只读取容量信息。
export function groupBudget(group,readValue=read,{detail=false}={}){
  if(!group.startsWith('/')||group.split('/').includes('..'))throw Error('无效的 cgroup 路径');
  let memory=null,cpus=null,cpuQuota=null,memoryLimit=null;
  const min=(a,b)=>a===null?b:Math.min(a,b);
  for(let path=group;;path=posix.dirname(path)){
    const load=key=>{try{return readValue(posix.join('/sys/fs/cgroup',path,key)).trim();}catch{return '';}};
    const current=number(load('memory.current'));
    for(const key of ['memory.max','memory.high']){
      const limit=number(load(key));
      if(limit!==null){
        if(detail&&current===null)throw Error('无法核对 cgroup 当前内存用量 '+path);
        if(current!==null){
          const remaining=Math.max(0,limit-current);
          if(memory===null||remaining<memory)memoryLimit={path,key,limit,current,remaining};
          memory=min(memory,remaining);
        }
      }
    }
    const [quota,period]=load('cpu.max').split(/\s+/).map(number);
    if(quota&&period){
      cpuQuota=min(cpuQuota,quota/period);
      cpus=min(cpus,Math.max(1,Math.floor(quota/period)));
    }
    const mask=load('cpuset.cpus.effective');
    if(/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(mask)){
      const count=mask.split(',').reduce((n,r)=>{const [a,b=a]=r.split('-').map(Number);return n+b-a+1;},0);
      cpus=min(cpus,count);
    }
    if(path==='/')break;
  }
  return {memory,cpus,...(detail?{cpuQuota,memoryLimit}:{})};
}

export function linuxAvailable(meminfo,fallback,group){
  const kb=meminfo.match(/^MemAvailable:\s*(\d+)\s+kB/m)?.[1];
  const systemAvailableBytes=kb===undefined?fallback:Number(kb)*1024;
  return {systemAvailableBytes,available:Math.min(systemAvailableBytes,group?.memory??Infinity),
    memorySource:kb===undefined?'os.freemem':'/proc/meminfo MemAvailable'};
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

// 两个固定名单均按日读取、串行运行。计算所有任务的归档及 WAL 预算。
export function estimateLowMemoryCapacity({sizes,annualCount,available,cores,heapLimit,diskFree,transferBytes=0,concurrency=1,original16=false}){
  if(concurrency!==1)throw Error('低内存模式只支持单并发，请设置 --concurrency 1');
  if(annualCount!==2||sizes.length!==(original16?14:12))throw Error('低内存估算须与指定的年度及策略池名单一致');
  if(!Number.isFinite(cores)||cores<0||![...sizes.filter(n=>n!==null),available,heapLimit,diskFree,transferBytes].every(n=>Number.isSafeInteger(n)&&n>=0))
    throw Error('无效的资源或快照大小');
  const jobs=annualCount+sizes.length,provisional=sizes.includes(null);
  // Windows / Node 24 的 727 日只读输入峰值。运行与存档的额外消耗须由短测复核。
  const measuredPeakBytes={coreAllA:171069440,klineAllA:177250304,poolMaxOf12:244957184};
  // 合成资金策略另行披露，待实际快照就绪后由只读测量和服务器短测复核。
  const syntheticFlowPeaks=original16?{capital_follow_v0:122867712,money_flow_kline_confirmation_v0:123224064}:null;
  const observed=Math.max(...Object.values(measuredPeakBytes),...Object.values(syntheticFlowPeaks||{}));
  const inputBudgetBytes=Math.max(256*MiB,Math.ceil(observed/(16*MiB))*16*MiB);
  const accountAndArchiveReserveBytes=256*MiB,systemReserveBytes=88*MiB;
  const proposedBytes=inputBudgetBytes+accountAndArchiveReserveBytes+systemReserveBytes;
  const diskNeededBytes=2*transferBytes+jobs*256*MiB+GiB;
  const blockers=[];
  if(heapLimit<LOW_MEMORY_MIN_HEAP_BYTES)blockers.push('NODE_HEAP_BUDGET');
  if(available<proposedBytes)blockers.push('MEMORY_BUDGET');
  if(cores<1)blockers.push('CPU_BUDGET');
  if(diskFree<diskNeededBytes)blockers.push('DISK_BUDGET');
  return {estimateOnly:true,mode:'low-memory',scope:original16?'original-16':'ready-14',provisional,annualCount,poolCount:sizes.length,
    ...(original16?{syntheticOnlyInputPeaksBytes:syntheticFlowPeaks,requiresServerShortTest:true}:{}),
    largestSnapshotBytes:Math.max(0,...sizes),proposed:1,maxConcurrency:1,proposedBytes,singleJobBytes:proposedBytes,
    measurementScope:'readonly_input_audit_only',measuredPeakBytes,inputBudgetBytes,accountAndArchiveReserveBytes,systemReserveBytes,
    heapMinimumBytes:LOW_MEMORY_MIN_HEAP_BYTES,cpuMinimum:1,diskNeededBytes,
    recommendedSlots:blockers.length||provisional?0:1,blockers};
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
function machine(output,systemd,lowMemory=false){
  const stats=statfsSync(output);
  const host={platform:process.platform,node:process.version,heapLimit:getHeapStatistics().heap_size_limit,
    cores:availableParallelism(),totalBytes:totalmem(),available:freemem(),diskFree:stats.bavail*stats.bsize};
  if(lowMemory){
    host.heapScope='current_process';
    host.diskByDirectory={outputs:host.diskFree};
    for(const name of ['backtest-batches','backtest-database','core-backtest','long-backtest']){
      const dir=join(output,name);
      if(!existsSync(dir))continue;
      const disk=statfsSync(dir);
      host.diskByDirectory[name]=disk.bavail*disk.bsize;
    }
    host.diskFree=Math.min(...Object.values(host.diskByDirectory));
  }
  if(process.platform==='linux'){
    let group=read('/proc/self/cgroup').match(/^0::(.+)$/m)?.[1];
    if(systemd){
      const info=command('systemctl',['show','mquant.service','-p','ControlGroup','-p','ActiveState']);
      group=info.stdout?.match(/^ControlGroup=(\/.+)$/m)?.[1];
      if(info.status!==0||!group||!/^ActiveState=active$/m.test(info.stdout))throw Error('未确认 mquant.service 的活动资源组');
      if(!existsSync('/sys/fs/cgroup'+group+'/memory.current'))throw Error('无法核对服务的 cgroup v2 内存限额');
    }
    if(group){
      if(lowMemory)host.cgroupPath=group;
      host.group=groupBudget(group,read,{detail:lowMemory});
      host.cores=Math.min(host.cores,host.group.cpus??Infinity);
      if(lowMemory)host.cores=Math.min(host.cores,host.group.cpuQuota??Infinity);
    }
    Object.assign(host,linuxAvailable(read('/proc/meminfo'),host.available,host.group));
  }else if(systemd)throw Error('--systemd 仅用于 Linux 目标机');
  return host;
}

// 名单来自固定批次，不能按当天恰好有文件的策略凑足 14 条。
export function inspectResourceInputs(inventory,actual,ready14=false,original16=false){
  if(ready14&&original16)throw Error('--original-16 和 --ready-14 不能同时使用');
  const blockers=[];
  if(!inventory.base||inventory.errors.length||inventory.missingShared.length)blockers.push('INPUT_FILES');
  const selected=ready14?READY_14_IDS:ORIGINAL_16_IDS;
  const annual=DAILY_STRATEGY_SPECS.filter(s=>selected.includes(s.id));
  const pools=POOL_STRATEGIES.filter(s=>selected.includes(s.id));
  const missing=new Set(inventory.missing);
  const ids=ORIGINAL_16_IDS;
  if(READY_14_IDS.length!==14||EXCLUDED_2_IDS.length!==2||new Set(ids).size!==16||
      ids.some(id=>registered.filter(s=>s.id===id).length!==1)||
      annual.length!==2||pools.length!==selected.length-2||inventory.total!==16||
      actual.strategies.length!==actual.total||ids.some(id=>actual.strategies.filter(s=>s.strategyId===id).length!==1)||
      inventory.missing.some(id=>!ids.includes(id)))blockers.push('STRATEGY_ROSTER');
  for(const id of selected){
    const row=actual.strategies.find(r=>r.strategyId===id);
    const sid=annual.some(s=>s.id===id)?inventory.base?.sha256:inventory.pools[id];
    if(!row?.ready||!sid||row.snapshotId!==sid)missing.add(id);
  }
  if(selected.some(id=>missing.has(id))||(!ready14&&!inventory.complete))blockers.push('INPUT_COVERAGE');
  const sizes=pools.map(({id})=>{
    const sid=inventory.pools[id];
    if(!sid)return null;
    if(actual.strategies.find(row=>row.strategyId===id)?.snapshotId!==sid)throw Error('检查期间输入发生变化 '+id);
    return inventory.files['outputs/pool-backtest/inputs/'+id+'/'+sid+'.json'].bytes;
  });
  const input={mode:ready14?'ready-14':'original-16',strategyIds:selected,excludedStrategyIds:ready14?EXCLUDED_2_IDS:[],
    total:selected.length,ready:selected.filter(id=>!missing.has(id)).length,missing:selected.filter(id=>missing.has(id)),
    fullPool:{total:inventory.total,ready:inventory.ready,missing:inventory.missing}};
  return {blockers,sizes,annualCount:annual.length,
    input:{...input,errors:inventory.errors,missingShared:inventory.missingShared,baseSha256:inventory.base?.sha256}};
}

export function checkResources(options={}){
  const lowMemory=options['low-memory']===true;
  const original16=options['original-16']===true;
  if(original16&&options['ready-14'])throw Error('--original-16 和 --ready-14 不能同时使用');
  if(lowMemory&&!original16&&options['ready-14']!==true)throw Error('--low-memory 仅支持 --ready-14 或 --original-16');
  const configured=options.concurrency??process.env.MQUANT_BACKTEST_CONCURRENCY;
  if(lowMemory&&Number(configured??1)!==1)throw Error('低内存模式只支持单并发，请设置 --concurrency 1');
  const root=resolve(options.root??join(tools,'..')),output=join(root,'outputs');
  const python=process.env.PYTHON||(process.platform==='win32'?'python':'python3');
  const inventoryRun=command(python,['-B',join(tools,'three_year_transfer.py'),'inventory','--root',root],600000);
  if(inventoryRun.status!==0)throw Error('无法执行 Python 输入核验。'+(inventoryRun.error?.message||inventoryRun.stderr?.slice(-350)));
  const inventory=JSON.parse(inventoryRun.stdout);
  const actual=inspectThreeYearInputs(root,registered);
  const {input,blockers,annualCount,sizes}=inspectResourceInputs(inventory,actual,options['ready-14']===true,original16);
  const wal={};
  for(const dir of ['backtest-batches','backtest-database','core-backtest','long-backtest']){
    const dest=join(output,dir);
    wal[dir]=checkWal(existsSync(dest)?dest:output);
  }
  const plan=options.plan?json(options.plan):null;
  if(plan&&(!Number.isSafeInteger(plan.transferBytes)||plan.transferBytes<0||!Array.isArray(plan.conflicts)))throw Error('迁移计划缺少有效字节数或冲突清单');
  if(plan&&(!plan.baseMatched||plan.conflicts.length))blockers.push('TRANSFER_CONFLICT');
  if(plan?.simulated)blockers.push('SIMULATED_PLAN');
  const host=machine(output,options.systemd,lowMemory);
  const concurrency=Number(configured??(lowMemory?1:annualCount+sizes.length));
  const estimator=lowMemory?estimateLowMemoryCapacity:estimateCapacity;
  const budget=estimator({...host,annualCount,sizes,concurrency,original16,transferBytes:plan?.transferBytes});
  const docker=command('docker',['image','inspect','--format','{{.Id}}',process.env.MQUANT_PYTHON_IMAGE||'python:3.12-slim']);
  const pythonImageAvailable=docker.status===0;
  if(options['require-python']&&!pythonImageAvailable)blockers.push('PYTHON_DOCKER_IMAGE');
  blockers.push(...budget.blockers);
  if(lowMemory&&blockers.length)budget.recommendedSlots=0;
  return {schema:'mquant-resource-preflight.v1',checkedAt:new Date().toISOString(),scope:options.systemd?'mquant.service':'current_process',
    host,wal,pythonImageAvailable,pythonRequired:Boolean(options['require-python']),
    input,
    transfer:plan?{simulated:plan.simulated,bytes:plan.transferBytes}:null,
    budget,blockers,passed:!blockers.length,backtestExecuted:false,configurationChanged:false};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{
    const {values}=parseArgs({options:{root:{type:'string'},out:{type:'string'},plan:{type:'string'},
      concurrency:{type:'string'},systemd:{type:'boolean'},'require-python':{type:'boolean'},'ready-14':{type:'boolean'},'original-16':{type:'boolean'},'low-memory':{type:'boolean'}}});
    const result=checkResources(values),text=JSON.stringify(result,null,2)+'\n';
    if(values.out)writeFileSync(values.out,text,{flag:'wx'});
    process.stdout.write(text);
    if(!result.passed)process.exitCode=2;
  }catch(error){console.error('资源检查失败，'+error.message);process.exitCode=1;}
}
