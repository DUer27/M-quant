// 独立核对每个信号日、全部成分和来源。只读验收默认不发布，不执行账户。
import {readFileSync, writeFileSync, renameSync, createReadStream, existsSync, mkdirSync, constants, copyFileSync} from 'node:fs';
import {join, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {strict as assert} from 'node:assert';
import {poolStrategy} from '../platform/quant-factor-platform/backtest/pool-strategies.mjs';
import {selectPoolCandidates} from '../platform/quant-factor-platform/backtest/pool-adapter.mjs';
import {readPoolSnapshot, poolDefaultConfig, validatePoolData} from '../platform/quant-factor-platform/backtest/pool-data.mjs';
import {THREE_YEAR_RANGE as period} from '../platform/quant-factor-platform/backtest/three-year-inputs.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const folder=join(root,'outputs/audits/finish16-20261214'), staging=join(folder,'staging');
const quality='jq_quality_profit_liquidity_v1', capital='capital_follow_v0', kline='money_flow_kline_confirmation_v0';
const read=file=>JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const load=name=>read(join(folder,name));
const digest=async file=>{
  const h=createHash('sha256');
  for await(const bytes of createReadStream(file))h.update(bytes);
  return h.digest('hex');
};

const verified=new Map();
async function verifySources(snapshot,spec){
  const sources=new Map();
  for(const {file,sha256} of snapshot.sourceFiles){
    const absolute=resolve(root,file);
    assert(absolute.startsWith(resolve(root)+sep),'来源文件越界');
    if(!verified.has(absolute))verified.set(absolute,await digest(absolute));
    assert.equal(verified.get(absolute),sha256,'来源指纹不符 '+file);
    sources.set(file,sha256);
  }
  assert.equal(sources.get(spec.source),snapshot.sourceScriptSha256);
  assert(sources.has('tools/prepare_three_year_jq_inputs.py'));
  if(spec.id===quality){
    for(const file of ['pit/evidence.json','pit/factors.json','pit/file-proof.json'])
      assert(sources.has('outputs/audits/finish16-20261214/'+file));
  }else assert(sources.has('tools/prepare_verified_flow_factors.py'));
}

async function checkOne(dir,id){
  const spec=poolStrategy(id);
  const {snapshot,manifest,file}=readPoolSnapshot(dir,id);
  assert.deepEqual(snapshot.period,period);
  assert.deepEqual(manifest.period,period);
  assert.equal(manifest.factorDates,727);
  await verifySources(snapshot,spec);
  const conf=poolDefaultConfig(spec,period);
  const normal=validatePoolData(snapshot,conf);
  assert.equal(normal.dates.length,727);
  assert.equal(normal.requiredDates.length,146);
  assert.deepEqual(Object.keys(snapshot.factorSnapshots),normal.dates);
  const report=id===quality?load('pit/factors.json'):null;
  const evidence=id===quality?load('pit/evidence.json'):null;
  const byCode=new Map();
  if(evidence){
    assert.equal(report.evidence.sha256,await digest(join(folder,'pit/evidence.json')));
    for(const row of evidence.rows){
      if(!byCode.has(row.code))byCode.set(row.code,[]);
      byCode.get(row.code).push(row);
    }
    for(const arr of byCode.values())arr.sort((a,b)=>b.period.localeCompare(a.period));
  }
  const metrics={strategyId:id,snapshotId:manifest.snapshotId,status:'passed_readonly_input_audit',
    tradingDays:normal.dates.length,signalDates:normal.requiredDates.length,fullCrossSections:0,rows:0,
    minRows:Infinity,excluded:0,selected:0,allMissing:0,allMissingSelected:0,complete:0,selectedComplete:0,
    sourceFiles:snapshot.sourceFiles.length,backtestExecuted:false};
  for(const day of normal.dates){
    const data=snapshot.factorSnapshots[day], cut=day+'T18:30:00+08:00';
    assert.equal(data.asOf,cut);
    assert(data.membershipAvailableAt<=cut && data.rows.length>=spec.minCrossSection);
    assert.equal(data.sourceVersion,snapshot.sourceScriptSha256);
    assert.equal(new Set(data.members).size,300);
    assert.deepEqual([...data.rows,...data.excluded].map(r=>r.code).sort(),data.members);
    for(const row of data.excluded)assert(row.reason);
    for(const row of data.rows){
      const bar=normal.bars[row.code][day];
      assert.equal(bar.isST,'0');
      assert.equal(bar.tradestatus,'1');
      assert.equal(bar.close,row.values.close);
      assert.equal(bar.amount,row.values.money);
      assert(row.availableAt===cut && row.dataAsOf===day+'T15:00:00+08:00');
      assert.deepEqual(Object.keys(row.values).sort(),[...Object.keys(spec.factors),'close','money'].sort());
      if(evidence){
        const f=row.financialSource;
        const actual=byCode.get(row.code).find(r=>r.publishedDate<day);
        assert(actual && actual.period===f.period && actual.publishedDate===f.publishedDate);
        assert.deepEqual(Object.keys(actual.reasons).sort(),[...f.neutralFields].sort());
        if(!f.neutralFields.length)metrics.complete++;
        if(f.neutralFields.length===8)metrics.allMissing++;
      }
    }
    const {selected}=selectPoolCandidates(spec,data.rows,[],spec.topN);
    if(report){
      const expected=report.referenceTop30[day];
      assert.equal(expected.length,30);
      assert.equal(selected.length,30);
      selected.forEach((row,i)=>{
        assert.equal(row.code,expected[i][0],day+' 排名差异 '+i);
        assert(Math.abs(row.score-expected[i][1])<=1.01e-12,day+' 分数不符');
        if(!row.financialSource.neutralFields.length)metrics.selectedComplete++;
        if(row.financialSource.neutralFields.length===8)metrics.allMissingSelected++;
      });
    }
    metrics.fullCrossSections++;
    metrics.selected+=selected.length;
    metrics.rows+=data.rows.length;
    metrics.excluded+=data.excluded.length;
    metrics.minRows=Math.min(metrics.minRows,data.rows.length);
  }
  assert.equal(metrics.rows+metrics.excluded,218100);
  assert.equal(metrics.fullCrossSections,727);
  return {metrics,file,manifest};
}

async function publish(result){
  const {file,manifest}=result;
  const dir=join(root,'outputs/pool-backtest/inputs',manifest.strategyId);
  mkdirSync(dir,{recursive:true});
  const latest=join(dir,'latest.json'), target=join(dir,manifest.snapshotId+'.json');
  if(existsSync(latest))assert.equal(read(latest).snapshotId,manifest.snapshotId,'已有其他正式输入，拒绝覆盖');
  if(!existsSync(target))copyFileSync(file,target,constants.COPYFILE_EXCL);
  assert.equal(await digest(target),manifest.snapshotId,'发布文件内容改变');
  if(!existsSync(latest)){
    const tmp=latest+'.'+process.pid+'.tmp';
    writeFileSync(tmp,JSON.stringify(manifest),{flag:'wx'});
    renameSync(tmp,latest);
  }
  assert.equal(readPoolSnapshot(root,manifest.strategyId).manifest.snapshotId,manifest.snapshotId);
}

const args=process.argv.slice(2);
assert(args.every(a=>['--financial','--funds','--publish','--installed'].includes(a)));
assert(args.includes('--financial')!==args.includes('--funds'),'选择 --financial 或 --funds');
assert(!(args.includes('--publish')&&args.includes('--installed')));
const ids=args.includes('--financial')?[quality]:[capital,kline];
const results=[];
for(const id of ids){
  const result=await checkOne(args.includes('--installed')?root:staging,id);
  console.log(JSON.stringify(result.metrics));
  results.push(result);
}
if(args.includes('--publish'))for(const result of results)await publish(result);
const suffix=args.includes('--installed')?'installed':args.includes('--publish')?'published':'staged';
const dest=join(folder,(ids.length===1?'quality-':'flow-')+suffix+'.json');
writeFileSync(dest+'.tmp',JSON.stringify({checkedAt:new Date().toISOString(),period,
  phase:suffix,checks:results.map(r=>r.metrics),backtestExecuted:false},null,2));
renameSync(dest+'.tmp',dest);

