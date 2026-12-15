import {warehousePath} from '../warehouse-paths.mjs';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {readCoreSnapshot,prepareCoreConfig,validateCoreData,CORE_WINDOW} from './core-data.mjs';
import {readDailyUpdate} from '../paper-daily-update.mjs';
import {validateUnifiedHistory} from '../paper-unified-history.mjs';
import {PAPER_INPUT_STRATEGIES,paperRowsHash} from './paper-input-contract.mjs';

const sha=value=>createHash('sha256').update(value).digest('hex');
const blocked=message=>Object.assign(Error(message),{status:409,code:'PAPER_INPUT_BLOCKED'});
const validDay=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;

export function paperInputRange(reference,input={}){
  const start=input.start===undefined?reference.period.start:input.start,end=input.end===undefined?reference.period.end:input.end;
  if(!validDay(start)||!validDay(end)||start>end)throw blocked('请选择有效且顺序正确的冻结开始、结束日期');
  if(start<reference.period.start||end>reference.period.end)throw blocked(`历史成分、交易状态、公司行动和基准审计仅覆盖${reference.period.start}至${reference.period.end}；所选区间需要补齐对应审计数据`);
  prepareCoreConfig({period:{start,end,endPolicy:'explicit'}});
  if(!reference.calendar.includes(start)||!reference.calendar.includes(end))throw blocked('冻结开始、结束日期必须是已审计交易日，不能自动改成相邻日期');
  return {start,end,warmupStart:reference.period.warmupStart};
}

// Shared, read-only audit. Freezing consumes exactly this candidate, then rebuilds the original factors.
// It never fetches vendors, changes publication pointers, or opens a paper account for writing.
export function auditPaperInput({projectRoot,period={},strategyId=PAPER_INPUT_STRATEGIES[0],universeId='csi300',onProgress=()=>{}}={}){
  const checks=[],blockers=[];let blockerCount=0;
  const add=(code,message,extra={})=>{blockerCount++;if(blockers.length<100)blockers.push({code,message,...extra});};
  const check=(id,label,state,message)=>checks.push({id,label,state,message});
  const result={schema:'paper-input-readiness.v1',checkedAt:new Date().toISOString(),requestedRange:{start:period.start??CORE_WINDOW.start,end:period.end??CORE_WINDOW.end},
    strategyId,universeId,supportedStrategies:PAPER_INPUT_STRATEGIES,availableRange:null,publication:null,metadataSnapshotId:null,
    checks,blockers,blockerCount:0,canFreeze:false,coverage:{stocks:0,checkedStocks:0,failedStocks:0,paperRows:0,suspensionRows:0,sessions:0},
    boundary:'只读取本机已发布日K与固定审计数据；核验通过后仍需离线重算原公式并冻结，已有账户与冻结版本不变。'};
  const finish=()=>{result.blockerCount=blockerCount;result.canFreeze=blockerCount===0;return {readiness:result};};
  if(!PAPER_INPUT_STRATEGIES.includes(strategyId))add('STRATEGY_NOT_CONNECTED','该策略尚未接通模拟盘冻结输入；当前支持核心量价与K线辅助确认');
  if(universeId!=='csi300')add('UNIVERSE_NOT_AUDITED','当前仅开放沪深300历史成分；其他股票池需要独立历史成员及规则审计');
  let reference,metadata,snapshot,range;
  try{
    ({snapshot:reference,manifest:metadata}=readCoreSnapshot(projectRoot));
    if(reference.source!=='baostock')throw blocked('当前状态审计基准不是独立已审计来源');
    result.metadataSnapshotId=metadata.snapshotId;
    result.availableRange={start:reference.period.start>CORE_WINDOW.start?reference.period.start:CORE_WINDOW.start,end:reference.period.end<CORE_WINDOW.end?reference.period.end:CORE_WINDOW.end};
    range=paperInputRange(reference,period);result.requestedRange={start:range.start,end:range.end};
    snapshot=structuredClone(reference);snapshot.period=range;
    snapshot.calendar=snapshot.calendar.filter(day=>day<=range.end);
    for(const stock of Object.values(snapshot.stocks))stock.bars=stock.bars.filter(row=>row.date<=range.end);
    snapshot.memberships=Object.fromEntries(Object.entries(snapshot.memberships).filter(([day])=>day>=range.start&&day<=range.end));
    snapshot.factors=Object.fromEntries(Object.entries(snapshot.factors).filter(([day])=>day>=range.start&&day<=range.end));
    check('range','区间与交易规则','passed',`${range.start}—${range.end}；保留${range.warmupStart}起的预热历史`);
    const config=prepareCoreConfig({period:{start:range.start,end:range.end,endPolicy:'explicit'}}).config;
    const data=validateCoreData(snapshot,config);
    result.coverage.stocks=Object.keys(snapshot.stocks).length;result.coverage.sessions=data.dates.length;
    check('metadata','历史成分、状态、公司行动、基准与预热','passed',`${data.dates.length}个交易日，${result.coverage.stocks}只；审计SHA ${metadata.snapshotId.slice(0,12)}`);
  }catch(error){add('AUDITED_RANGE_OR_METADATA',error.message);check('metadata','审计区间与配套数据','blocked',error.message);return finish();}
  let script,publication,publicationBytes;
  const runtime=warehousePath(projectRoot,'market'),publicationFile=join(runtime,'paper-market/daily-records.json');
  try{
    script=readFileSync(join(projectRoot,'outputs/core-backtest/preparation/formula/original-script.py'),'utf8').replace(/^\uFEFF/,'').replace(/\r\n/g,'\n');
    if(sha(script)!==reference.formula.sourceScriptSha256)throw blocked('本机原公式脚本与审计版本不一致，不能重算模拟盘因子');
    check('formula','原公式离线脚本','passed','脚本SHA一致；冻结时重新计算因子，不复制旧回测信号或收益');
  }catch(error){add('FORMULA_SCRIPT_UNAVAILABLE',error.code==='ENOENT'?'原公式离线脚本缺失，不能准备模拟盘回测':error.message);check('formula','原公式离线脚本','blocked',blockers.at(-1).message);}
  try{
    publicationBytes=readFileSync(publicationFile);publication=JSON.parse(publicationBytes);
    if(publication.schema!=='mquant.paper-daily-records.v1'||!publication.codes||!Object.keys(publication.codes).length)throw blocked('模拟盘尚无有效的日K发布回执');
    result.publication={target:publication.target,runId:publication.last_run,published:Object.keys(publication.codes).length,latestVerified:publication.last_codes?.length||0};
  }catch(error){add('PUBLICATION_UNAVAILABLE',error.code==='ENOENT'?'模拟盘日K发布回执缺失':error.message);check('prices','已发布日K、SHA与逐行核对','blocked',blockers.at(-1).message);return finish();}
  const binding={schema:'paper-backtest-input.v1',metadataSnapshotId:metadata.snapshotId,metadataSource:'baostock.audited_snapshot',publicationSha256:sha(publicationBytes),
    publicationRunId:publication.last_run,publicationTarget:publication.target,strategies:PAPER_INPUT_STRATEGIES,
    crossCheck:{ohlcAbsoluteTolerance:.011,volumeSharesAbsoluteTolerance:101,amountRelativeTolerance:.0001,amountAbsoluteTolerance:10000},
    factorRebuild:{scriptSha256:script?sha(script):null,formulaSha256:reference.formula.formulaSha256,recomputed:false},stocks:{},counts:{stocks:result.coverage.stocks,paperRows:0,suspensionRows:0}};
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
  const stocks=Object.entries(snapshot.stocks).sort(([a],[b])=>a.localeCompare(b)),beforePrices=blockerCount;
  for(const [code,stock]of stocks){
    const before=blockerCount;
    try{
      const receipt=publication.codes[code];
      if(!receipt||receipt.checked_through<range.end)throw blocked(code+'尚无覆盖回测结束日的模拟盘核验回执，不能移除该历史成员');
      const file=join(runtime,'unified-history',code+'.json');let base=null,baseHash=null;
      if(existsSync(file)){const bytes=readFileSync(file);base=JSON.parse(bytes);baseHash=sha(bytes);}
      if(baseHash!==receipt.fingerprint?.base)throw blocked(code+'模拟盘基包与发布回执不一致');
      const saved=readDailyUpdate(runtime,code,base,{fingerprint:receipt.fingerprint});validateUnifiedHistory(saved,code,today,{closedThrough:publication.target});
      if(receipt.code!==code||receipt.rows!==saved.rows.length||receipt.data_date!==saved.rows.at(-1)?.d)throw blocked(code+'模拟盘发布回执与实际条数或末日不一致');
      const paper=new Map(saved.rows.map(row=>[row.d,row]));
      stock.bars=stock.bars.map(meta=>{
        const gap=message=>add('PAPER_ROW_INVALID',code+' '+meta.date+message,{stock:code,date:meta.date});
        if(!['0','1'].includes(meta.tradestatus)||!['0','1'].includes(meta.isST)||meta.adjustflag!=='3'){gap('历史状态审计缺失');return meta;}
        if(meta.tradestatus==='0'){
          if(paper.has(meta.date)&&paper.get(meta.date).volume_shares>0)gap('模拟盘成交与已审计停牌状态冲突');
          binding.counts.suspensionRows++;return {...meta,marketSource:'audited_suspension'};
        }
        const actual=paper.get(meta.date);
        if(!actual){gap('交易日缺少模拟盘日K，不以审计基准行情替代');return meta;}
        if(['open','high','low','close'].some((field,i)=>Math.abs(actual[['o','h','l','c'][i]]-Number(meta[field]))>.011))gap('模拟盘原价与审计基准存在来源差异');
        if(Math.abs(actual.volume_shares-Number(meta.volume))>101)gap('模拟盘成交量与审计基准差异超出整手精度');
        if(!Number.isFinite(actual.amount)||actual.amount<0||Math.abs(actual.amount-Number(meta.amount))>Math.max(10000,Number(meta.amount)*.0001))gap('成交额缺失或单位/来源核对未通过');
        binding.counts.paperRows++;
        return {...meta,open:actual.o,high:actual.h,low:actual.l,close:actual.c,volume:actual.volume_shares,amount:actual.amount,marketSource:'paper_daily'};
      });
      stock.evidence={paperDaily:{provider:'mquant.unified.daily.raw',fingerprint:receipt.fingerprint,runId:receipt.run_id,checkedThrough:receipt.checked_through},metadata:{snapshotId:metadata.snapshotId,evidence:reference.stocks[code].evidence}};
      binding.stocks[code]={base:baseHash,overlay:receipt.fingerprint.overlay,receiptRunId:receipt.run_id,checkedThrough:receipt.checked_through,rowsSha256:paperRowsHash(stock.bars)};
    }catch(error){add('PAPER_STOCK_UNAVAILABLE',error.message,{stock:code});}
    result.coverage.checkedStocks++;if(blockerCount>before)result.coverage.failedStocks++;
    if(result.coverage.checkedStocks%10===0)onProgress({phase:'paper_prices',processed:result.coverage.checkedStocks,total:stocks.length});
  }
  Object.assign(result.coverage,{paperRows:binding.counts.paperRows,suspensionRows:binding.counts.suspensionRows});
  check('prices','已发布日K、SHA与逐行核对',blockerCount===beforePrices?'passed':'blocked',`${result.coverage.checkedStocks}只已检查，${result.coverage.failedStocks}只有缺口；交易日日K ${binding.counts.paperRows}条，明确停牌估值 ${binding.counts.suspensionRows}条`);
  try{if(sha(readFileSync(publicationFile))!==binding.publicationSha256||readCoreSnapshot(projectRoot).manifest.snapshotId!==metadata.snapshotId)throw blocked('检查期间发布或审计版本已改变，请重新检查；已有冻结输入保留');}
  catch(error){add('INPUT_CHANGED_DURING_AUDIT',error.message);}
  check('rebuild','原公式重算与冻结','pending','检查不执行回测；点击冻结后离线重算，并生成独立SHA版本');
  finish();
  return {readiness:result,snapshot,metadata,script,publicationFile,binding};
}
