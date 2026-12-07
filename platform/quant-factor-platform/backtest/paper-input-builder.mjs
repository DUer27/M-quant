import {readFileSync,writeFileSync,mkdirSync,existsSync,renameSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readCoreSnapshot,validateCoreData,prepareCoreConfig,CORE_WINDOW} from './core-data.mjs';
import {readDailyUpdate} from '../paper-daily-update.mjs';
import {validateUnifiedHistory} from '../paper-unified-history.mjs';
import {PAPER_INPUT_SOURCE,PAPER_INPUT_STRATEGIES,paperRowsHash,validatePaperInputContract} from './paper-input-contract.mjs';
const sha=value=>createHash('sha256').update(value).digest('hex');
const read=file=>JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const fail=message=>{throw Object.assign(Error(message),{status:409,code:'PAPER_INPUT_BLOCKED'});};
const atomic=(file,value)=>{mkdirSync(dirname(file),{recursive:true});const temp=file+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(value));renameSync(temp,file);};

export async function buildPaperInput({projectRoot,storageRoot=join(projectRoot,'outputs/paper-backtest-inputs'),python='python',jobId=randomUUID(),onProgress=()=>{}}={}){
  const runtime=join(projectRoot,'outputs/live-market-data'),publicationFile=join(runtime,'paper-market/daily-records.json'),publicationBytes=readFileSync(publicationFile),publication=JSON.parse(publicationBytes);
  if(publication.schema!=='mquant.paper-daily-records.v1'||!publication.codes)fail('模拟盘尚无有效的日K发布回执');
  const {snapshot:reference,manifest:metadata}=readCoreSnapshot(projectRoot);
  if(reference.source!=='baostock')fail('当前状态审计基准不是独立已审计来源');
  validateCoreData(reference,prepareCoreConfig().config);
  const snapshot=structuredClone(reference),stocks=Object.entries(snapshot.stocks).sort(([a],[b])=>a.localeCompare(b));
  const scriptFile=join(projectRoot,'outputs/core-backtest/preparation/formula/original-script.py');
  const script=readFileSync(scriptFile,'utf8').replace(/^\uFEFF/,'').replace(/\r\n/g,'\n');
  if(sha(script)!==reference.formula.sourceScriptSha256)fail('本机原公式脚本与审计版本不一致，不能重算模拟盘因子');
  const binding={schema:'paper-backtest-input.v1',metadataSnapshotId:metadata.snapshotId,metadataSource:'baostock.audited_snapshot',publicationSha256:sha(publicationBytes),
    publicationRunId:publication.last_run,publicationTarget:publication.target,strategies:PAPER_INPUT_STRATEGIES,
    crossCheck:{ohlcAbsoluteTolerance:.011,volumeSharesAbsoluteTolerance:101,amountRelativeTolerance:.0001,amountAbsoluteTolerance:10000},
    factorRebuild:{scriptSha256:sha(script),formulaSha256:reference.formula.formulaSha256,recomputed:false},stocks:{},counts:{stocks:stocks.length,paperRows:0,suspensionRows:0}};
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
  for(let i=0;i<stocks.length;i++){
    const [code,stock]=stocks[i],receipt=publication.codes[code];
    if(!receipt||receipt.checked_through<CORE_WINDOW.end)fail(code+'尚无覆盖回测结束日的模拟盘核验回执，不能移除该历史成员');
    const baseFile=join(runtime,'unified-history',code+'.json');let base=null,baseHash=null;
    if(existsSync(baseFile)){const bytes=readFileSync(baseFile);base=JSON.parse(bytes);baseHash=sha(bytes);}
    if(baseHash!==receipt.fingerprint?.base)fail(code+'模拟盘基包与发布回执不一致');
    const saved=readDailyUpdate(runtime,code,base,{fingerprint:receipt.fingerprint});validateUnifiedHistory(saved,code,today,{closedThrough:publication.target});
    if(receipt.code!==code||receipt.rows!==saved.rows.length||receipt.data_date!==saved.rows.at(-1)?.d)fail(code+'模拟盘发布回执与实际条数或末日不一致');
    const paper=new Map(saved.rows.map(row=>[row.d,row]));
    const rows=stock.bars.map(meta=>{
      if(!['0','1'].includes(meta.tradestatus)||!['0','1'].includes(meta.isST)||meta.adjustflag!=='3')fail(code+' '+meta.date+'历史状态审计缺失');
      if(meta.tradestatus==='0'){
        if(paper.has(meta.date)&&paper.get(meta.date).volume_shares>0)fail(code+' '+meta.date+'模拟盘成交与已审计停牌状态冲突');
        binding.counts.suspensionRows++;return {...meta,marketSource:'audited_suspension'};
      }
      const actual=paper.get(meta.date);if(!actual)fail(code+' '+meta.date+'交易日缺少模拟盘日K，不以审计基准行情替代');
      for(const [field,key]of [['open','o'],['high','h'],['low','l'],['close','c']])if(Math.abs(actual[key]-Number(meta[field]))>.011)fail(code+' '+meta.date+'模拟盘原价与审计基准存在来源差异');
      if(Math.abs(actual.volume_shares-Number(meta.volume))>101)fail(code+' '+meta.date+'模拟盘成交量与审计基准差异超出整手精度');
      if(!Number.isFinite(actual.amount)||actual.amount<0||Math.abs(actual.amount-Number(meta.amount))>Math.max(10000,Number(meta.amount)*.0001))fail(code+' '+meta.date+'成交额缺失或单位/来源核对未通过');
      binding.counts.paperRows++;
      return {...meta,open:actual.o,high:actual.h,low:actual.l,close:actual.c,volume:actual.volume_shares,amount:actual.amount,marketSource:'paper_daily'};
    });
    stock.bars=rows;stock.evidence={paperDaily:{provider:'mquant.unified.daily.raw',fingerprint:receipt.fingerprint,runId:receipt.run_id,checkedThrough:receipt.checked_through},metadata:{snapshotId:metadata.snapshotId,evidence:reference.stocks[code].evidence}};
    binding.stocks[code]={base:baseHash,overlay:receipt.fingerprint.overlay,receiptRunId:receipt.run_id,checkedThrough:receipt.checked_through,rowsSha256:paperRowsHash(rows)};
    if((i+1)%10===0)onProgress({phase:'paper_prices',processed:i+1,total:stocks.length});
  }
  snapshot.source=PAPER_INPUT_SOURCE;snapshot.paperInput=binding;
  snapshot.availabilityModel='模拟盘已发布不复权日K + 固定审计快照的逐日交易/ST状态、历史成分、公司行动及基准；明确停牌记录使用审计估值并单列。原公式按决策日及以前数据重新计算，收盘后18:30可见；属于历史重建，不证明供应商原始逐条发布时间。';
  const working=join(storageRoot,'preparation',jobId);mkdirSync(working,{recursive:true});
  const input=join(working,'input.json'),original=join(working,'original-script.py'),factorsFile=join(working,'factors.json');writeFileSync(input,JSON.stringify(snapshot));writeFileSync(original,script);
  onProgress({phase:'rebuilding_factors',processed:0,total:20});
  const helper=fileURLToPath(new URL('../../../tools/rebuild_paper_backtest_factors.py',import.meta.url));
  execFileSync(python,[helper,'--input',input,'--source-script',original,'--output',factorsFile,'--evidence-dir',join(working,'formula')],{windowsHide:true,timeout:240000,maxBuffer:2*1024*1024,encoding:'utf8',env:{...process.env,PYTHONIOENCODING:'utf-8',PYTHONDONTWRITEBYTECODE:'1'}});
  const rebuilt=read(factorsFile);if(rebuilt.formula.formulaSha256!==binding.factorRebuild.formulaSha256||rebuilt.formula.sourceScriptSha256!==binding.factorRebuild.scriptSha256)fail('原公式离线重算身份不一致');
  snapshot.factors=rebuilt.factors;snapshot.formula=rebuilt.formula;binding.factorRebuild.recomputed=true;
  binding.factorRebuild.helperSha256=sha(readFileSync(helper,'utf8').replace(/\r\n/g,'\n'));
  validatePaperInputContract(snapshot);onProgress({phase:'validating',processed:20,total:20});
  const audit=validateCoreData(snapshot,prepareCoreConfig().config).audit;
  if(sha(readFileSync(publicationFile))!==binding.publicationSha256||readCoreSnapshot(projectRoot).manifest.snapshotId!==metadata.snapshotId)fail('准备期间模拟盘或审计版本已改变，保留此前快照，请重新准备');
  const bytes=Buffer.from(JSON.stringify(snapshot)),snapshotId=sha(bytes),directory=join(storageRoot,'snapshots',snapshotId);mkdirSync(directory,{recursive:true});
  const file=join(directory,'data.json');if(existsSync(file)){if(sha(readFileSync(file))!==snapshotId)fail('已有同名模拟盘冻结输入损坏');}else{const temp=join(directory,'data.'+jobId+'.tmp');writeFileSync(temp,bytes,{flag:'wx'});renameSync(temp,file);}
  const manifest={schema:'paper-backtest-input-manifest.v1',snapshotId,sha256:snapshotId,dataSource:'paper-daily',source:PAPER_INPUT_SOURCE,period:snapshot.period,stocks:stocks.length,sessions:20,
    strategies:PAPER_INPUT_STRATEGIES,createdAt:new Date().toISOString(),inputBinding:binding,bytes:bytes.length,audit};
  atomic(join(directory,'manifest.json'),manifest);atomic(join(storageRoot,'latest-snapshot.json'),manifest);
  return manifest;
}
