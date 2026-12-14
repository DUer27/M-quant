import {readFileSync,existsSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {parentPort,workerData} from 'node:worker_threads';
import {validateUnifiedHistory} from './paper-unified-history.mjs';
import {readDailyUpdate} from './paper-daily-update.mjs';
import {computeKlineFromHistories,adjustKlineHistory,KLINE_FORMULA_SHA256} from './backtest/kline-factors.mjs';
import {rankKlineCandidates} from './backtest/adapters/kline-confirmation.mjs';
import {KLINE_STRATEGY_SPEC} from './backtest/spec.mjs';
import {referenceForDay,joinPaperRows,paperWindow} from './paper-screen-reference.mjs';
import {paperHash} from './paper-execution.mjs';
import {screenMembership} from './paper-screen-coverage.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const date=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
export function validateMarketScreenQuery(body){
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!['strategy_id','price_basis','as_of','top_n','request_id'].includes(key)))throw Error('市场筛选含未知参数');
  if(body.strategy_id!=='kline_assisted_confirmation')throw Error('当前市场筛选已适配K线辅助确认策略，其他策略需独立接入');
  if(body.price_basis!=='original_adjusted')throw Error('当前只允许原策略复权口径，缺少证据的股票不入选');
  if(body.as_of!==undefined&&!date(body.as_of))throw Error('筛选日期需为有效交易日期');
  if(!Number.isInteger(body.top_n)||body.top_n<1||body.top_n>50)throw Error('入选数量需为1—50只');
  if(!/^[A-Za-z0-9._:-]{1,120}$/.test(body.request_id||''))throw Error('请提供稳定的市场筛选请求编号');
  return {strategy_id:body.strategy_id,price_basis:body.price_basis,...(body.as_of?{as_of:body.as_of}:{}),top_n:body.top_n,request_id:body.request_id};
}

export function rankMarketKline(histories,day,topN){
  const computed=computeKlineFromHistories(histories,day,Object.keys(histories).sort());
  const ranked=rankKlineCandidates(computed.rows),byCode=new Map(computed.rows.map(row=>[row.code,row.values]));
  return {matched:ranked.length,selected:ranked.slice(0,topN).map((row,i)=>({...row,rank:i+1,values:byCode.get(row.code),reason:'加权K线≥0.62、趋势背景≥0.45、派发风险≤0.62；候选内按原权重排序'})),formula:computed.formula};
}

export function runMarketScreen({projectRoot,query,id,now=new Date().toISOString(),onProgress=()=>{},onVerifiedHistories}){
  query=validateMarketScreenQuery(query);
  const runtime=join(projectRoot,'outputs/live-market-data'),pubFile=join(runtime,'paper-market/daily-records.json'),pubBytes=readFileSync(pubFile),pub=JSON.parse(pubBytes);
  if(pub.schema!=='mquant.paper-daily-records.v1'||!pub.codes||typeof pub.codes!=='object'||Array.isArray(pub.codes)||!date(pub.target)||Object.keys(pub.codes).length>8000)throw Error('没有有效的已发布股票日线回执');
  const calendarBytes=readFileSync(join(runtime,'calendar.json')),calendar=JSON.parse(calendarBytes).dates;
  if(!Array.isArray(calendar)||calendar.some(day=>!date(day))||new Set(calendar).size!==calendar.length||calendar.some((day,i)=>i&&day<=calendar[i-1]))throw Error('交易日历缺失、无序或重复');
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date(now));
  if(pub.target>today||+new Date(now)<Date.parse(pub.target+'T16:30:00+08:00'))throw Error('目标日线尚未闭合，不使用当日未完成行情');
  if(!calendar.includes(pub.target))throw Error('发布目标日期不在已知交易日历中');
  const dataDate=query.as_of||pub.target;
  if(dataDate>pub.target||!calendar.includes(dataDate))throw Error('筛选日期超出已发布行情或不属于已知交易日');
  if(+new Date(now)<Date.parse(dataDate+'T18:30:00+08:00'))throw Error('原策略收盘后因子可见时间尚未到达');
  const nextSession=calendar.find(day=>day>dataDate)||null;
  const libraryBytes=readFileSync(join(projectRoot,'platform/quant-factor-platform/config/stock-library.json')),library=JSON.parse(libraryBytes),names=new Map((library.stocks||[]).map(stock=>[stock.code,stock.name]));
  let reference=null,referenceId=null;
  try{const data=referenceForDay(projectRoot,dataDate);reference=data.snapshot;referenceId=data.manifest.snapshotId;}
  catch(error){if(error.code!=='ENOENT')throw error;}
  const fromPaper=reference?.schema==='paper.screen-reference.v1';
  const expected=calendar.filter(day=>day<=dataDate).slice(-241),histories={},rejected=[],inputs=[],codes=Object.keys(pub.codes).sort(),namesUsed={};let processed=0;
  const membership=screenMembership(reference,dataDate);
  const members=new Set((membership?.members||[]).map(row=>String(row.code).split('.').at(-1)));
  if(membership)for(const code of codes){
    const receipt=pub.codes[code],name=String(names.get(code)||receipt?.name||'');
    try{
      if(!/^\d{6}$/.test(code))throw Error('证券代码无效');
      if(!membership||membership.versionDates?.some(day=>!date(day)||day>dataDate))throw Error('缺少筛选日已核验沪深300成分');
      if(!members.has(code))throw Error('不属于原策略当日沪深300股票池');
      if(receipt?.code!==code||!date(receipt.checked_through)||receipt.checked_through<dataDate||!date(receipt.data_date)||receipt.data_date<dataDate)throw Error('缺少筛选日已发布行情');
      const basePath=join(runtime,'unified-history',code+'.json');let base=null;
      if(existsSync(basePath)){if(statSync(basePath).size>12*1024*1024)throw Error('单股历史超过读取上限');base=JSON.parse(readFileSync(basePath));}
      const saved=readDailyUpdate(runtime,code,base,{fingerprint:receipt.fingerprint});validateUnifiedHistory(saved,code,today,{closedThrough:pub.target});
      if(saved.rows.length!==receipt.rows||saved.rows.at(-1)?.d!==receipt.data_date)throw Error('发布回执与历史内容不一致');
      const meta=reference?.stocks?.[code];
      if(!meta||typeof meta.evidence?.adjustments?.parameters?.end_date!=='string'||meta.evidence.adjustments.parameters.end_date<dataDate||!Array.isArray(meta.adjustments))throw Error('原策略复权/状态证据未覆盖筛选日');
      const window=fromPaper?paperWindow(meta,saved.rows,expected,code):null;
      const visible=window?.rows||saved.rows.filter(row=>row.d<=dataDate).slice(-241),dates=new Set(visible.map(row=>row.d));
      if(visible.length<121||expected.slice(-Math.min(241,visible.length)).some(day=>!dates.has(day)))throw Error('预热不足121根或窗口存在交易日缺口');
      if(visible.some(row=>row.amount==null||!Number.isFinite(row.amount)||row.amount<0)||!(visible.at(-1).volume_shares>0&&visible.at(-1).amount>0))throw Error('成交额缺失或最新日没有有效成交量额');
      const raw=fromPaper?joinPaperRows(meta,visible,code):meta.bars.filter(row=>row.date<=dataDate),rows=raw.slice(-241);
      if(rows.length!==visible.length||rows.some((row,i)=>row.date!==visible[i].d)||rows.at(-1).tradestatus!=='1'||rows.at(-1).isST!=='0')throw Error('原策略历史状态或对应窗口未核验');
      histories[code]=adjustKlineHistory(raw,meta,dataDate,code);
      if(!histories[code].every(row=>Number.isFinite(row.amount)&&row.amount>=0)||!(histories[code].at(-1).volume>0&&histories[code].at(-1).amount>0))throw Error('原策略成交量额不足');
      namesUsed[code]=meta.name||name;inputs.push({code,fingerprint:receipt.fingerprint,...(window?{suspensions:window.suspensions}:{})});
    }catch(error){delete histories[code];rejected.push({code,name,reason:error.message});}
    processed++;if(processed%50===0||processed===codes.length)onProgress({processed,total:codes.length,eligible:Object.keys(histories).length});
  }
  const eligible=Object.keys(histories).length,ranked=eligible>=80?rankMarketKline(histories,dataDate,query.top_n):{matched:0,selected:[],formula:{formulaSha256:KLINE_FORMULA_SHA256}};
  if(sha(readFileSync(pubFile))!==sha(pubBytes)||sha(readFileSync(join(runtime,'calendar.json')))!==sha(calendarBytes)||sha(readFileSync(join(projectRoot,'platform/quant-factor-platform/config/stock-library.json')))!==sha(libraryBytes))throw Error('筛选期间发布数据、日历或股票名录变化，请重新运行');
  if(referenceId&&referenceForDay(projectRoot,dataDate).manifest.snapshotId!==referenceId)throw Error('原策略复权证据在筛选期间变化');
  const inputsHash=paperHash(inputs),strategyId='paper_kline_adjusted_screen_v1',version='kline-market-adjusted.v1';
  const unsupported=ranked.selected.filter(row=>!/^(00|30|60)\d{4}$/.test(row.code)).map(row=>({...row,name:namesUsed[row.code],reason:'按原策略入选，但当前连续模拟撮合尚未适配该证券板块；保留现金，不用更低排名股票替补'}));
  const selected=ranked.selected.filter(row=>/^(00|30|60)\d{4}$/.test(row.code)).map(row=>({...row,name:namesUsed[row.code],target_weight:Math.min(.1,1/ranked.selected.length)}));
  const analysis={status:!membership||eligible<80?'data_unavailable':!ranked.matched?'no_match':!selected.length?'unsupported':'ready',evaluated:!!membership&&eligible>=80};
  const result={schema:'paper.market-screen.v1',id,query,createdAt:now,strategyId,strategyVersion:version,sourceStrategyId:KLINE_STRATEGY_SPEC.id,priceBasis:query.price_basis,dataDate,nextSession,analysis,universe:{scope:'csi300_point_in_time_with_verified_data',sourceMembers:membership?members.size:null,published:codes.length,eligible,rejected:rejected.length,dataChecked:processed,libraryVersion:library.version},matched:analysis.evaluated?ranked.matched:null,selected,unsupported,rejected,formula:{...ranked.formula,weights:KLINE_STRATEGY_SPEC.factorWeights,thresholds:KLINE_STRATEGY_SPEC.entryThresholds},provenance:{publicationHash:sha(pubBytes),calendarHash:sha(calendarBytes),libraryHash:sha(libraryBytes),inputsHash,referenceId},blocker:!membership?'缺少筛选日已核验沪深300成分，尚未进行策略评估':eligible<80?'满足数据要求的截面不足80只，尚未进行策略评估':!selected.length?'没有股票通过原策略门槛且被当前模拟撮合支持':!nextSession?'交易日历没有下一交易日，禁止生成可执行信号':null,brokerExecutionAllowed:false,
    note:'严格沿用原策略沪深300历史成分、复权计算、门槛和排序。缺少复权、历史状态或日线证据的股票不入选；缺失可能改变可用截面，覆盖数量单独披露。'};
  if(fromPaper)Object.assign(result.provenance,{priceSource:'paper-daily',suspensionRows:inputs.reduce((n,r)=>n+r.suspensions.length,0)});
  if(fromPaper&&analysis.evaluated)onVerifiedHistories?.(histories,namesUsed);
  return {...result,checksum:paperHash(result)};
}

if(parentPort&&workerData?.kind==='paper-market-screen'){
  try{parentPort.postMessage({type:'result',result:runMarketScreen({...workerData,onProgress:progress=>parentPort.postMessage({type:'progress',progress})})});}
  catch(error){parentPort.postMessage({type:'failure',error:error.message});}
}
