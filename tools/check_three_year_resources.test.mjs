import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {mkdtempSync,mkdirSync,rmSync,readdirSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {groupBudget,estimateCapacity,estimateLowMemoryCapacity,inspectResourceInputs,linuxAvailable,checkResources} from './check_three_year_resources.mjs';
import {READY_14_IDS,EXCLUDED_2_IDS,ORIGINAL_16_IDS} from './three_year_ready14.mjs';
import {DAILY_STRATEGY_SPECS} from '../platform/quant-factor-platform/backtest/spec.mjs';
import {POOL_STRATEGIES} from '../platform/quant-factor-platform/backtest/pool-strategies.mjs';

const MiB=2**20,GiB=2**30;
const good={cores:16,available:48*GiB,heapLimit:4*GiB,diskFree:20*GiB,annualCount:2,
  sizes:[420*MiB,200*MiB,150*MiB],concurrency:5};
test('服务和父级的 CPU、内存上限取最紧的一层，无上限不折算成零',()=>{
  const dir='/sys/fs/cgroup/app';
  const limits=new Map([
    [dir+'/cpu.max','280000 100000'],[dir+'/memory.current','220'],[dir+'/memory.high','330'],
    [dir+'/svc/cpu.max','max 100000'],[dir+'/svc/cpuset.cpus.effective','1-3,5,8-9'],
    [dir+'/svc/memory.current','100'],[dir+'/svc/memory.max','280']
  ]);
  assert.deepEqual(groupBudget('/app/svc',p=>limits.get(p)??''),{cpus:2,memory:110});
  limits.set(dir+'/svc/memory.current','290');
  assert.equal(groupBudget('/app/svc',p=>limits.get(p)??'').memory,0);
  assert.throws(()=>groupBudget('/../x'));
});
test('低内存预检取 Linux 可用内存、容器根及父组剩余额度的最小值，保留小数 CPU 配额',()=>{
  const limits=new Map([
    ['/sys/fs/cgroup/cpu.max','50000 100000'],['/sys/fs/cgroup/memory.max',String(GiB)],
    ['/sys/fs/cgroup/memory.current',String(500*MiB)],['/sys/fs/cgroup/app/memory.current','0'],
    ['/sys/fs/cgroup/app/memory.max','max'],['/sys/fs/cgroup/app/cpu.max','max 100000'],
  ]);
  const group=groupBudget('/app',path=>limits.get(path)??'',{detail:true});
  assert.equal(group.memory,524*MiB);assert.equal(group.cpuQuota,.5);
  assert.equal(group.memoryLimit.path,'/');assert.equal(group.memoryLimit.current,500*MiB);
  assert.throws(()=>groupBudget('/app',path=>path.endsWith('memory.current')?'':limits.get(path)??'',{detail:true}),/当前内存/);
  const mem=linuxAvailable('MemAvailable:     665600 kB\n',10*MiB,group);
  assert.equal(mem.systemAvailableBytes,650*MiB);assert.equal(mem.available,524*MiB);
  assert.equal(linuxAvailable('MemAvailable: 0 kB',10*MiB,group).available,0);
  assert.equal(linuxAvailable('',200*MiB,group).available,200*MiB);
});
test('低内存单任务预算独立于普通整表估计，磁盘、V8 堆和 CPU 限制继续生效',()=>{
  const low={...good,available:650*MiB,sizes:Array(12).fill(440*MiB),concurrency:1,cores:1,heapLimit:320*MiB};
  const result=estimateLowMemoryCapacity(low);
  assert.equal(result.proposed,1);assert.equal(result.recommendedSlots,1);assert.equal(result.maxConcurrency,1);
  assert.equal(result.inputBudgetBytes+result.accountAndArchiveReserveBytes+result.systemReserveBytes,result.singleJobBytes);
  assert.ok(result.inputBudgetBytes>=Math.max(...Object.values(result.measuredPeakBytes)));
  assert.equal(result.diskNeededBytes,14*256*MiB+GiB);
  assert.deepEqual(result.blockers,[]);
  assert.ok(estimateCapacity(low).blockers.includes('MEMORY_BUDGET'));
  for(const [name,patch] of [['MEMORY_BUDGET',{available:result.singleJobBytes-1}],['CPU_BUDGET',{cores:.5}],
    ['DISK_BUDGET',{diskFree:result.diskNeededBytes-1}],['DISK_BUDGET',{transferBytes:10*GiB}],
    ['NODE_HEAP_BUDGET',{heapLimit:320*MiB-1}]]){
    const actual=estimateLowMemoryCapacity({...low,...patch});
    assert.deepEqual(actual.blockers,[name]);assert.equal(actual.recommendedSlots,0);
  }
  assert.equal(estimateLowMemoryCapacity({...low,sizes:Array(12).fill(null)}).recommendedSlots,0);
  assert.throws(()=>estimateLowMemoryCapacity({...low,concurrency:2}),/单并发/);
  assert.throws(()=>estimateLowMemoryCapacity({...low,annualCount:1}),/年度/);
  assert.throws(()=>checkResources({'low-memory':true}),/ready-14/);
  assert.throws(()=>checkResources({'low-memory':true,'ready-14':true,concurrency:2}),/单并发/);
});
test('按最大并发任务估算，内存不足时缩小建议并发，显式并发正确计入',()=>{
  const all=estimateCapacity(good);
  assert.deepEqual(all.blockers,[]);
  assert.equal(all.recommendedSlots,5);
  const constrained={...good,available:all.singleJobBytes};
  assert.equal(estimateCapacity(constrained).recommendedSlots,1);
  assert.deepEqual(estimateCapacity(constrained).blockers,['MEMORY_BUDGET']);
  assert.deepEqual(estimateCapacity({...constrained,concurrency:1}).blockers,[]);
  assert.equal(estimateCapacity({...good,available:1}).recommendedSlots,0);
  assert.deepEqual(estimateCapacity({...good,cores:1}).blockers,['CPU_BUDGET']);
  for(const concurrency of [0,-2,1.5,201,NaN])assert.throws(()=>estimateCapacity({...good,concurrency}));
});
test('容量检查独立考虑迁移暂存、字符串大小和堆限制',()=>{
  const result=estimateCapacity({...good,transferBytes:10*GiB});
  assert.deepEqual(result.blockers,['DISK_BUDGET']);
  assert.equal(result.recommendedSlots,0);
  assert.ok(estimateCapacity({...good,sizes:[600*MiB]}).blockers.includes('JSON_STRING_LIMIT_RISK'));
  assert.ok(estimateCapacity({...good,heapLimit:1*GiB}).blockers.includes('NODE_HEAP_BUDGET'));
  assert.throws(()=>estimateCapacity({...good,transferBytes:-1}));
});
test('尚未生成的输入按最大已知快照估算，空项目不凭空给出并发建议',()=>{
  const result=estimateCapacity({...good,sizes:[420*MiB,null]});
  assert.equal(result.provisional,true);
  assert.equal(result.workerBytes[0],result.workerBytes[1]);
  const empty=estimateCapacity({...good,sizes:[null]});
  assert.ok(empty.blockers.includes('NO_INPUT_SIZE_SAMPLE'));
  assert.equal(empty.recommendedSlots,0);
});
function fixture(missing=[...EXCLUDED_2_IDS]){
  const base={sha256:'f'.repeat(64)},ready=16-missing.length;
  const inventory={base,pools:{},files:{},missing,errors:[],missingShared:[],ready,total:16,complete:ready===16};
  const strategies=[...DAILY_STRATEGY_SPECS,...POOL_STRATEGIES].filter(s=>ORIGINAL_16_IDS.includes(s.id)).map(({id},i)=>{
    if(missing.includes(id))return {strategyId:id,ready:false};
    if(DAILY_STRATEGY_SPECS.some(s=>s.id===id))return {strategyId:id,ready:true,snapshotId:base.sha256};
    const sid=i.toString(16).repeat(64);
    inventory.pools[id]=sid;
    inventory.files['outputs/pool-backtest/inputs/'+id+'/'+sid+'.json']={bytes:EXCLUDED_2_IDS.includes(id)?500*MiB:100*MiB};
    return {strategyId:id,ready:true,snapshotId:sid};
  });
  return [inventory,{strategies,ready,total:strategies.length,allReady:ready===16}];
}
test('新浪研究版就绪不能替代原资金流，研究版缺失不影响原16条资源估算',()=>{
  for(const missing of [EXCLUDED_2_IDS,[]]){
    const [inventory,actual]=fixture(missing);
    const extras=POOL_STRATEGIES.filter(s=>s.sinaResearch);
    assert.equal(extras.length,2);
    for(const {id} of extras)actual.strategies.push({strategyId:id,ready:!!missing.length});
    Object.assign(actual,{total:18,ready:16,allReady:false});
    const result=inspectResourceInputs(inventory,actual);
    assert.deepEqual(result,inspectResourceInputs(inventory,actual,false,true));
    assert.equal(result.input.total,16);
    assert.equal(result.input.ready,16-missing.length);
    assert.deepEqual(result.input.missing,missing);
    assert.deepEqual(result.blockers,missing.length?['INPUT_COVERAGE']:[]);
    assert.deepEqual(inspectResourceInputs(inventory,actual,true).blockers,[]);
  }
});
test('固定原16条仅在两个资金快照都齐备时通过，不受其他新策略影响',()=>{
  const [inventory,actual]=fixture([]);
  actual.strategies.push({strategyId:'qe_future',ready:false});
  actual.total++;actual.allReady=false;
  const checked=inspectResourceInputs(inventory,actual,false,true);
  assert.deepEqual(checked.blockers,[]);
  assert.deepEqual(checked.input.strategyIds,[...READY_14_IDS,...EXCLUDED_2_IDS]);
  const low=estimateLowMemoryCapacity({...good,...checked,concurrency:1,original16:true});
  assert.equal(low.scope,'original-16');
  assert.equal(low.diskNeededBytes,5*GiB);
  assert.equal(low.poolCount,14);
  assert.equal(low.recommendedSlots,1);
  for(const id of EXCLUDED_2_IDS){
    const missing=inspectResourceInputs(...fixture([id]),false,true);
    assert.deepEqual(missing.input.missing,[id]);
    assert.ok(missing.blockers.includes('INPUT_COVERAGE'));
    assert.equal(estimateLowMemoryCapacity({...good,...missing,concurrency:1,original16:true}).recommendedSlots,0);
  }
  assert.throws(()=>checkResources({'original-16':true,'ready-14':true}),/不能同时/);
  assert.throws(()=>checkResources({'original-16':true,'low-memory':true,concurrency:2}),/单并发/);
  assert.throws(()=>estimateLowMemoryCapacity({...good,sizes:Array(12).fill(123),original16:true,concurrency:1}),/名单/);
});
test('默认检查仍要求16条，首批只估算2条年度策略与含 JQ 财务质量的12条专属策略',()=>{
  const args=fixture(),full=inspectResourceInputs(...args),first=inspectResourceInputs(...args,true);
  assert.deepEqual(full.blockers,['INPUT_COVERAGE']);
  assert.equal(full.input.total,16);
  assert.equal(full.sizes.length,14);
  assert.equal(first.input.ready,14);
  assert.equal(first.input.total,14);
  assert.equal(first.input.fullPool.ready,14);
  assert.deepEqual(first.input.strategyIds,READY_14_IDS);
  assert.deepEqual(first.input.excludedStrategyIds,EXCLUDED_2_IDS);
  assert.ok(first.input.strategyIds.includes('jq_quality_profit_liquidity_v1'));
  assert.deepEqual([...first.input.excludedStrategyIds].sort(),['capital_follow_v0','money_flow_kline_confirmation_v0']);
  assert.deepEqual(first.input.missing,[]);
  assert.deepEqual(first.blockers,[]);
  assert.equal(first.annualCount,2);
  assert.equal(first.sizes.length,12);
  const capacity=estimateCapacity({...good,...first,concurrency:16});
  assert.equal(capacity.proposed,14);
  assert.equal(capacity.provisional,false);
  assert.deepEqual(estimateCapacity({...good,...first,concurrency:14,cores:3}).blockers,['CPU_BUDGET']);
  const complete=fixture([]);
  assert.deepEqual(inspectResourceInputs(...complete).blockers,[]);
  assert.deepEqual(inspectResourceInputs(...complete,true).sizes,first.sizes);
});
test('即使总数仍是14条，任意指定项缺失、换成其他项或输入改变均不放行',()=>{
  for(const id of READY_14_IDS){
    const result=inspectResourceInputs(...fixture([id,...EXCLUDED_2_IDS.slice(1)]),true);
    assert.ok(result.blockers.includes('INPUT_COVERAGE'),id);
    assert.deepEqual(result.input.missing,[id]);
    assert.equal(result.input.ready,13);
  }
  const [inventory,actual]=fixture();
  actual.strategies[0].snapshotId='changed';
  assert.ok(inspectResourceInputs(inventory,actual,true).blockers.includes('INPUT_COVERAGE'));
  actual.strategies[0].strategyId='other';
  assert.ok(inspectResourceInputs(inventory,actual,true).blockers.includes('STRATEGY_ROSTER'));
  const [disk,spec]=fixture();
  spec.strategies.find(s=>s.strategyId in disk.pools).snapshotId='changed';
  assert.throws(()=>inspectResourceInputs(disk,spec,true),/输入发生变化/);
});
test('首批仍阻断共享输入缺失、磁盘校验错误及年度底库缺失',()=>{
  for(const change of [{missingShared:['memberships']},{errors:['未通过散列检查']},{base:null}]){
    const [inventory,actual]=fixture();
    assert.ok(inspectResourceInputs({...inventory,...change},actual,true).blockers.includes('INPUT_FILES'));
  }
});
test('空项目只做资源预检，返回未通过并且不触碰已有数据库和上次报告',t=>{
  const root=mkdtempSync(join(tmpdir(),'mquant-resources-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path=join(root,'outputs/backtest-database'),out=join(root,'receipt.json');
  mkdirSync(path,{recursive:true});
  writeFileSync(join(path,'results.sqlite'),'untouched');
  const run=(output=out,...flags)=>spawnSync(process.execPath,[fileURLToPath(new URL('./check_three_year_resources.mjs',import.meta.url)),
    '--root',root,'--out',output,'--concurrency','1',...flags],{encoding:'utf8',windowsHide:true,timeout:40000});
  const result=run();assert.equal(result.status,2,result.stderr);
  const receipt=JSON.parse(readFileSync(out,'utf8'));
  assert.equal(receipt.passed,false);
  assert.equal(receipt.backtestExecuted,false);
  assert.ok(receipt.blockers.includes('INPUT_COVERAGE'));
  assert.deepEqual(readdirSync(path),['results.sqlite']);
  assert.equal(readFileSync(join(path,'results.sqlite'),'utf8'),'untouched');
  assert.equal(run().status,1);
  assert.deepEqual(JSON.parse(readFileSync(out,'utf8')),receipt);
  const plan=join(root,'plan.json');
  writeFileSync(plan,JSON.stringify({simulated:true,conflicts:['latest.json'],baseMatched:false,transferBytes:0}));
  const partial=run(join(root,'14.json'),'--ready-14','--plan',plan);
  assert.equal(partial.status,2,partial.stderr);
  const check=JSON.parse(partial.stdout);
  assert.equal(check.input.total,14);
  assert.equal(check.budget.workerBytes.length,14);
  assert.deepEqual(check.input.missing,READY_14_IDS);
  for(const code of ['INPUT_COVERAGE','INPUT_FILES','SIMULATED_PLAN','TRANSFER_CONFLICT'])
    assert.ok(check.blockers.includes(code));
  const low=run(join(root,'small.json'),'--ready-14','--low-memory');
  assert.equal(low.status,2,low.stderr);
  const parsed=JSON.parse(low.stdout);
  assert.equal(parsed.budget.mode,'low-memory');
  assert.equal(parsed.budget.proposed,1);assert.equal(parsed.budget.recommendedSlots,0);
  assert.equal(parsed.host.heapScope,'current_process');
  assert.ok(parsed.blockers.includes('INPUT_COVERAGE'));
  assert.equal(parsed.host.diskFree,Math.min(...Object.values(parsed.host.diskByDirectory)));
});
