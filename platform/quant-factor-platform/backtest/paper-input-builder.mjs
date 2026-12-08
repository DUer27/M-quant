import {readFileSync,writeFileSync,mkdirSync,existsSync,renameSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readCoreSnapshot,validateCoreData,prepareCoreConfig} from './core-data.mjs';
import {PAPER_INPUT_SOURCE,PAPER_INPUT_STRATEGIES,validatePaperInputContract} from './paper-input-contract.mjs';
import {auditPaperInput} from './paper-input-audit.mjs';
const sha=value=>createHash('sha256').update(value).digest('hex');
const read=file=>JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const fail=message=>{throw Object.assign(Error(message),{status:409,code:'PAPER_INPUT_BLOCKED'});};
const atomic=(file,value)=>{mkdirSync(dirname(file),{recursive:true});const temp=file+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(value));renameSync(temp,file);};

export async function buildPaperInput({projectRoot,storageRoot=join(projectRoot,'outputs/paper-backtest-inputs'),python='python',jobId=randomUUID(),period={},onProgress=()=>{}}={}){
  const candidate=auditPaperInput({projectRoot,period,onProgress});
  if(!candidate.readiness.canFreeze)fail(candidate.readiness.blockers.map(row=>row.message).join('；'));
  const {snapshot,metadata,script,publicationFile,binding}=candidate,coverage=candidate.readiness.coverage;
  snapshot.source=PAPER_INPUT_SOURCE;snapshot.paperInput=binding;
  snapshot.availabilityModel='模拟盘已发布不复权日K + 固定审计快照的逐日交易/ST状态、历史成分、公司行动及基准；明确停牌记录使用审计估值并单列。原公式按决策日及以前数据重新计算，收盘后18:30可见；属于历史重建，不证明供应商原始逐条发布时间。';
  const working=join(storageRoot,'preparation',jobId);mkdirSync(working,{recursive:true});
  const input=join(working,'input.json'),original=join(working,'original-script.py'),factorsFile=join(working,'factors.json');writeFileSync(input,JSON.stringify(snapshot));writeFileSync(original,script);
  onProgress({phase:'rebuilding_factors',processed:0,total:coverage.sessions});
  const helper=fileURLToPath(new URL('../../../tools/rebuild_paper_backtest_factors.py',import.meta.url));
  execFileSync(python,[helper,'--input',input,'--source-script',original,'--output',factorsFile,'--evidence-dir',join(working,'formula')],{windowsHide:true,timeout:240000,maxBuffer:2*1024*1024,encoding:'utf8',env:{...process.env,PYTHONIOENCODING:'utf-8',PYTHONDONTWRITEBYTECODE:'1'}});
  const rebuilt=read(factorsFile);if(rebuilt.formula.formulaSha256!==binding.factorRebuild.formulaSha256||rebuilt.formula.sourceScriptSha256!==binding.factorRebuild.scriptSha256)fail('原公式离线重算身份不一致');
  snapshot.factors=rebuilt.factors;snapshot.formula=rebuilt.formula;binding.factorRebuild.recomputed=true;
  binding.factorRebuild.helperSha256=sha(readFileSync(helper,'utf8').replace(/\r\n/g,'\n'));
  validatePaperInputContract(snapshot);onProgress({phase:'validating',processed:coverage.sessions,total:coverage.sessions});
  const audit=validateCoreData(snapshot,prepareCoreConfig({period:{start:snapshot.period.start,end:snapshot.period.end,endPolicy:'explicit'}}).config).audit;
  if(sha(readFileSync(publicationFile))!==binding.publicationSha256||readCoreSnapshot(projectRoot).manifest.snapshotId!==metadata.snapshotId)fail('准备期间模拟盘或审计版本已改变，保留此前快照，请重新准备');
  const bytes=Buffer.from(JSON.stringify(snapshot)),snapshotId=sha(bytes),directory=join(storageRoot,'snapshots',snapshotId);mkdirSync(directory,{recursive:true});
  const file=join(directory,'data.json');if(existsSync(file)){if(sha(readFileSync(file))!==snapshotId)fail('已有同名模拟盘冻结输入损坏');}else{const temp=join(directory,'data.'+jobId+'.tmp');writeFileSync(temp,bytes,{flag:'wx'});renameSync(temp,file);}
  let manifest={schema:'paper-backtest-input-manifest.v1',snapshotId,sha256:snapshotId,dataSource:'paper-daily',source:PAPER_INPUT_SOURCE,period:snapshot.period,stocks:coverage.stocks,sessions:coverage.sessions,
    strategies:PAPER_INPUT_STRATEGIES,createdAt:new Date().toISOString(),inputBinding:binding,bytes:bytes.length,audit};
  const manifestFile=join(directory,'manifest.json');
  if(existsSync(manifestFile)){
    const existing=read(manifestFile);
    if(existing.schema!==manifest.schema||existing.dataSource!=='paper-daily'||existing.snapshotId!==snapshotId||existing.sha256!==snapshotId||existing.bytes!==bytes.length||JSON.stringify(existing.inputBinding)!==JSON.stringify(binding)||['start','end','warmupStart'].some(key=>existing.period?.[key]!==snapshot.period[key])||existing.stocks!==coverage.stocks||existing.sessions!==coverage.sessions)fail('已有同名输入档案清单不一致，保留原档案等待核查');
    manifest=existing;
  }else atomic(manifestFile,manifest);
  atomic(join(storageRoot,'latest-snapshot.json'),manifest);
  return manifest;
}
