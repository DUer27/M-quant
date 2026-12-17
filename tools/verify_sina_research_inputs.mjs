// 只验收两条新浪研究版的来源、时序和选股。没有账户、订单或收益计算。
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {constants,copyFileSync,createReadStream,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,writeFileSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {poolStrategy,SINA_RESEARCH_STRATEGIES,SINA_RESEARCH_VARIANT} from '../platform/quant-factor-platform/backtest/pool-strategies.mjs';
import {readPoolSnapshot,validatePoolData,poolDefaultConfig,preparePoolConfig} from '../platform/quant-factor-platform/backtest/pool-data.mjs';
import {selectPoolCandidates} from '../platform/quant-factor-platform/backtest/pool-adapter.mjs';
import {validateSinaObservation} from '../platform/quant-factor-platform/backtest/sina-flow-schedule.mjs';
import {THREE_YEAR_RANGE as period} from '../platform/quant-factor-platform/backtest/three-year-inputs.mjs';
import {EXCLUDED_2_IDS,READY_14_IDS} from './three_year_ready14.mjs';

process.env.MQUANT_LOW_MEMORY='1';
const root=realpathSync(fileURLToPath(new URL('..',import.meta.url)));
const audit=join(root,'outputs/audits/sina-research-v1');
const args=process.argv.slice(2);
const stageArg=args.find(a=>a.startsWith('--staging='));
const stage=realpathSync(stageArg?resolve(stageArg.slice(10)):join(audit,'staging'));
assert(stage.startsWith(audit+sep),'暂存目录必须在新浪审计目录内');
const modes=args.filter(a=>a!==stageArg);
assert(!modes.length||modes.length===1&&['--publish','--installed'].includes(modes[0]),'请选择暂存核验、--publish 或 --installed');
const phase=modes[0]==='--publish'?'published':modes[0]==='--installed'?'installed':'staged';
const read=file=>JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
async function hash(file){
  const h=createHash('sha256');
  for await(const chunk of createReadStream(file))h.update(chunk);
  return h.digest('hex');
}
const verified=new Map();
const membership='outputs/strategy-pool-data/memberships/000300.json';
const mappings='outputs/long-backtest/pipeline/verified-symbol-mappings.csv';
const index=read(join(root,membership));
const aliases=new Map(readFileSync(join(root,mappings),'utf8').trim().split(/\r?\n/).slice(1)
  .map(s=>s.split(',')).filter(r=>r[11]==='verified').map(r=>[r[1],r[0]]));
const evidence=read(join(stage,'evidence.json'));
assert.equal(evidence.requiredCount,219332);
assert.equal(evidence.sourceCount,219032);
assert.equal(evidence.flowMissing.length,300);
assert(evidence.flowMissing.every(([day])=>day==='2024-07-16'));
assert.equal(new Set(evidence.flowMissing.map(r=>r[1])).size,300);
const gaps=Object.fromEntries(Object.entries(evidence.affected).map(([d,cs])=>[d,cs.length]));
assert.deepEqual(SINA_RESEARCH_STRATEGIES.map(r=>r.parentId),EXCLUDED_2_IDS);
async function checkSources(snapshot,spec){
  const src=new Map();
  for(const {file,sha256} of snapshot.sourceFiles){
    const path=realpathSync(resolve(root,file));
    assert(path.startsWith(root+sep),'源文件越界');
    if(!verified.has(path))verified.set(path,await hash(path));
    assert.equal(verified.get(path),sha256,'源文件校验失败 '+file);
    src.set(file,sha256);
  }
  for(const f of [membership,mappings,'tools/prepare_sina_research_inputs.py','tools/prepare_verified_flow_factors.py',
      'tools/assemble_three_year_verified_flow.py','tools/prepare_three_year_jq_inputs.py',spec.source])assert(src.has(f),f);
  assert.equal(src.get(spec.source),snapshot.sourceScriptSha256);
  assert.equal(src.get('outputs/strategy-pool-data/derived/sina-history/raw.sqlite'),'ca86c50a44e35a35a0899ace4f0fc56904611c2b0f8d6fd754d0e5f965f0b949');
  assert(verified.has(realpathSync(join(stage,'evidence.json'))));
}
async function checkOne(spec){
  const {id,parentId}=spec;
  const {file,snapshot,manifest}=readPoolSnapshot(phase==='installed'?root:stage,id);
  const parent=poolStrategy(parentId);
  assert.deepEqual(parent.requiredEvidence,['historicalCapitalFlow']);
  assert.deepEqual(spec.requiredEvidence,['sinaResearchFlow']);
  assert.equal(manifest.variant,SINA_RESEARCH_VARIANT);
  assert.equal(snapshot.variant,SINA_RESEARCH_VARIANT);
  assert.deepEqual(snapshot.period,period);
  assert.deepEqual(manifest.period,period);
  assert.equal(manifest.factorDates,727);
  assert.equal(manifest.stocks,369);
  assert.equal(Object.keys(snapshot.stocks).length,369);
  assert.deepEqual(Object.keys(snapshot.inputEvidence),['sinaResearchFlow']);
  const proof=snapshot.inputEvidence.sinaResearchFlow;
  assert.equal(proof.originalId,parentId);
  assert.equal(proof.denominator,'r0+r1+r2+r3');
  assert.equal(proof.joinQuantEquivalenceVerified,false);
  assert.deepEqual(proof.gapWindows,gaps);
  await checkSources(snapshot,spec);
  const {config}=preparePoolConfig(poolDefaultConfig(spec,period),snapshot);
  const data=validatePoolData(snapshot,config);
  const schedule=data.audit.sinaSchedule;
  assert.deepEqual(data.dates,index.calendar.slice(1));
  assert.deepEqual(Object.keys(snapshot.factorSnapshots),data.dates);
  assert.equal(schedule.observationCount,146);
  assert.equal(schedule.decisionCount,144);
  assert.deepEqual(schedule.skipped.map(r=>[r.observationDate,r.reason]),[
    ['2024-07-16','sina_incomplete_five_day_window'],['2025-12-30','no_next_execution_session']]);
  const checks={id,parentId,snapshotId:manifest.snapshotId,sourceFiles:snapshot.sourceFiles.length,
    days:data.dates.length,rows:0,excluded:0,completeDates:0,schedule,datesWithCandidates:0,minSelected:30,maxSelected:0};
  const keys=[...Object.keys(spec.factors),'money','close'].sort();
  const decisions=[];
  for(const [i,day] of data.dates.entries()){
    const f=snapshot.factorSnapshots[day],next=data.dates[i+1]??null;
    const expected=index.memberships[day].map(c=>aliases.get(c)??c).sort();
    assert.equal(new Set(expected).size,300);
    assert.deepEqual(f.members,expected,day+' 历史成分不符');
    assert.deepEqual([...f.rows,...f.excluded].map(r=>r.code).sort(),expected);
    assert.equal(f.sourceVersion,snapshot.sourceScriptSha256);
    assert.equal(f.observationDate,day);
    assert(f.membershipAvailableAt<=day+'T18:30:00+08:00');
    assert(f.excluded.every(r=>r.reason));
    checks.rows+=f.rows.length;
    checks.excluded+=f.excluded.length;
    if(!next){
      assert.equal(f.skipReason,'no_next_decision_session');
      assert.equal(f.decisionDate,null);
      assert.equal(f.asOf,null);
      assert.equal(f.rows.length,0);
      assert(f.excluded.every(r=>r.reason===f.skipReason));
      continue;
    }
    validateSinaObservation({snapshot,factor:f,schedule:{observationDate:day,decisionDate:next,missingCount:gaps[day]??0},bars:data.bars,spec});
    if(gaps[day]){
      assert(!data.observationByDecision.has(next));
      continue;
    }
    checks.completeDates++;
    for(const {code,values} of f.rows){
      assert.deepEqual(Object.keys(values).sort(),keys);
      assert(Object.values(values).every(Number.isFinite));
      const bar=data.bars[code][day];
      assert(bar.isST==='0'&&bar.listedSessions>=60);
    }
    if(i%5===0&&i+2<data.dates.length){
      decisions.push(next);
      assert.equal(data.observationByDecision.get(next),day);
      const {selected}=selectPoolCandidates(spec,f.rows,[],spec.topN);
      if(selected.length)checks.datesWithCandidates++;
      checks.minSelected=Math.min(checks.minSelected,selected.length);
      checks.maxSelected=Math.max(checks.maxSelected,selected.length);
      assert(selected.length<=30&&selected.every(r=>Number.isFinite(r.score)));
    }
  }
  assert.deepEqual(data.requiredDates,decisions);
  assert.equal(checks.rows+checks.excluded,727*300);
  assert.equal(checks.completeDates,719);
  assert.equal(checks.rows,215452);
  console.log(JSON.stringify(checks));
  return {file,manifest,checks};
}
const results=[];
for(const spec of SINA_RESEARCH_STRATEGIES)results.push(await checkOne(spec));
if(phase==='published'){
  const target=join(root,'outputs/pool-backtest/inputs');
  mkdirSync(target,{recursive:true});
  const moves=[];
  for(const {file,manifest} of results){
    const dest=join(target,manifest.strategyId),name=manifest.snapshotId+'.json';
    if(existsSync(dest)){
      assert.deepEqual(read(join(dest,'latest.json')),manifest,'保留已存在的其他版本');
      assert.equal(await hash(join(dest,name)),manifest.snapshotId);
      continue;
    }
    const tmp=mkdtempSync(join(target,'.sina-'));
    copyFileSync(file,join(tmp,name),constants.COPYFILE_EXCL);
    assert.equal(await hash(join(tmp,name)),manifest.snapshotId);
    copyFileSync(join(file,'../latest.json'),join(tmp,'latest.json'),constants.COPYFILE_EXCL);
    assert.deepEqual(read(join(tmp,'latest.json')),manifest);
    moves.push({tmp,dest});
  }
  for(const {tmp,dest} of moves)renameSync(tmp,dest);
}
function save(name,value){
  const path=join(audit,name+'.json'),tmp=path+'.'+process.pid+'.tmp';
  writeFileSync(tmp,JSON.stringify(value,null,2)+'\n',{flag:'wx'});
  renameSync(tmp,path);
}
save(phase,{checkedAt:new Date().toISOString(),period,phase,checks:results.map(r=>r.checks),backtestExecuted:false});
if(phase==='installed')save('research16',{period,strategyIds:[...READY_14_IDS,...results.map(r=>r.manifest.strategyId)],
  excludedOriginalIds:EXCLUDED_2_IDS,researchOnlyIds:results.map(r=>r.manifest.strategyId),backtestExecuted:false});
