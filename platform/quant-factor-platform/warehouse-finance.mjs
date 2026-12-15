import {warehousePath} from './warehouse-paths.mjs';
import {readState,snapshot} from './financial-reports.mjs';
import {financeFields} from './assets/finance-fields.js';
import {codesOf,timestamp,createStrategyDataAccess} from './backtest/adapters/data-access.mjs';

function fail(message,code='FIELD_UNAVAILABLE',status=409){
  throw Object.assign(Error(message),{status,code});
}
function number(value){
  if(typeof value!=='number'&&(typeof value!=='string'||!/^[-+]?\d+(\.\d+)?$/.test(value)))return null;
  return Number.isFinite(Number(value))?Number(value):null;
}
function publicationTime(state,meta){
  const legacy=state.attempt?.state==='published'&&state.attempt.version===meta.version?state.attempt.time:null;
  const time=meta.publishedAt||legacy||meta.collectedAt;
  return Math.max(timestamp(time),timestamp(meta.collectedAt));
}

// Only state.json can authorize a version. A held candidate is never eligible.
export function createWarehouseFinancials(projectRoot,{preview=false}={}){
  const states=new Map(),cache=new Map(),used=new Map();
  async function readOne(code,fields,cutoff){
    const dir=warehousePath(projectRoot,'financial',code);
    if(!states.has(code))states.set(code,readState(dir));
    const state=await states.get(code);
    if(!state.published)fail(code+' 暂无已核验财报，请先到采集中心采集','DATASET_UNAVAILABLE',404);
    const meta=[state.published,...(state.history||[]).slice().reverse()].find(m=>publicationTime(state,m)<=cutoff);
    if(!meta)fail(code+' 在该时点尚无已入库版本，无法使用事后采集的数据','DATASET_UNAVAILABLE');
    if(meta.code!==code)fail('财报版本与证券不一致');
    if(!cache.has(meta.version)){
      const data=await snapshot(dir,meta);
      if(data.collectedAt!==meta.collectedAt)fail('财报版本时间不一致');
      const rows=data.records.map(({date,notice,metrics})=>({date,notice,metrics}));
      if(cache.size>=50)cache.delete(cache.keys().next().value);
      cache.set(meta.version,rows);
    }
    const row=cache.get(meta.version)[0];
    if(!row||!row.notice||!row.date||row.date>row.notice)fail(code+' 财报日期无效');
    // The source only supplies a day. Do not infer availability during the announcement day.
    const publishedAt=row.notice+'T23:59:59.999+08:00';
    const availableAt=new Date(Math.max(publicationTime(state,meta),timestamp(publishedAt))).toISOString();
    if(timestamp(availableAt)>cutoff)fail(code+' 在该时点尚未完成公告或入库','DATASET_UNAVAILABLE');
    const values={};
    for(const field of fields){
      const [name]=financeFields[field];
      values[field]=number(row.metrics[name]);
      if(!preview&&values[field]===null)fail(code+' '+name+'缺失或已隔离，不能补零');
    }
    return {code,reportPeriod:row.date,publishedAt,availableAt,values,version:meta.version};
  }
  async function getFinancialsAsOf({codes,fields,asOf}){
    codesOf(codes);
    const cutoff=timestamp(asOf);
    if(!Array.isArray(fields)||!fields.length||new Set(fields).size!==fields.length||
      fields.some(f=>typeof f!=='string'||!Object.hasOwn(financeFields,f)))fail('请选择已接入的标准财务字段','FIELD_UNAVAILABLE',400);
    const rows=[];
    for(const code of codes)rows.push(await readOne(code,fields,cutoff));
    for(const row of rows)used.set(row.version,{code:row.code,version:row.version,reportPeriod:row.reportPeriod,availableAt:row.availableAt});
    return {sourceVersion:rows.map(r=>r.version).join(','),asOf,rows};
  }
  return {getFinancialsAsOf,versions:()=>[...used.values()]};
}
export function strategyFinancials(projectRoot){
  const financials=createWarehouseFinancials(projectRoot);
  return {...createStrategyDataAccess({financials}),versions:financials.versions};
}
export async function serveFundamentals({projectRoot,req,reply,supplied,lookup}){
  try{
    const p=new URL(req.url,'http://localhost').searchParams;
    const code=p.get('code'),asOf=p.get('asOf'),consumer=p.get('consumer');
    if(!['backtest','research'].includes(consumer)||!/^[036]\d{5}$/.test(code))return reply(400,{error:'请指定调用模块和沪深股票代码'});
    if(timestamp(asOf)>Date.now())return reply(400,{error:'截止时间不能晚于当前时间'});
    const stock=lookup(code);
    if(!stock)return reply(404,{error:'股票库未收录该代码'});
    const fields=p.has('fields')?p.get('fields').split(','):Object.keys(financeFields);
    const provider=createWarehouseFinancials(projectRoot,{preview:true});
    const result=await provider.getFinancialsAsOf({codes:[code],asOf,fields});
    supplied(consumer==='backtest'?'回测时点核验':'策略研究','新浪三大财报与东财财务指标',result.sourceVersion);
    return reply(200,{...result,name:stock.name,fields:Object.fromEntries(fields.map(f=>[f,financeFields[f]]))});
  }catch(error){
    return error.status?reply(error.status,{error:error.message,code:error.code}):reply(500,{error:'财报版本无法读取或校验失败'});
  }
}
