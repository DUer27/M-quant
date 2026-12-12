import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {validateGapQuery} from './gap-audit-worker.mjs';
const bad=message=>Object.assign(Error(message),{status:400});
export function createGapAuditService({projectRoot,storageRoot=path.join(projectRoot,'outputs/backtest-gap-audit'),workerFactory=(url,options)=>new Worker(url,options)}={}){
  let worker=null,result=null,state={state:'idle',processed:0,total:0};
  const latest=path.join(storageRoot,'latest.json');
  try{if(fs.existsSync(latest)){const saved=JSON.parse(fs.readFileSync(latest,'utf8'));if(saved.schema!=='mquant.gap-audit.v1'||!Array.isArray(saved.stocks))throw Error('审计归档格式无效');result=saved;state={state:'ready',processed:result.stocks.length,total:result.stocks.length,finishedAt:result.finishedAt};}}catch(error){state={state:'failed',processed:0,total:0,error:'原审计归档不可用：'+error.message};}
  function summary(){return {...state,result:result?{id:result.id,finishedAt:result.finishedAt,range:result.range,scope:result.scope,publication:result.publication,metadata:result.metadata,counts:result.counts,matrix:result.matrix,checks:result.checks}:null};}
  function detail(query={}){
    if(Object.keys(query).some(key=>!['category','search','offset','limit'].includes(key)))throw bad('不接受未知筛选参数');
    const category=query.category||'all',search=String(query.search||'').trim().slice(0,100),offset=Number(query.offset||0),limit=Number(query.limit||50);
    if(!['all','missing','error','metadata','prices_complete'].includes(category)||!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>200)throw bad('筛选或分页参数无效');
    if(!result)return {id:null,total:0,offset,limit,rows:[]};
    const rows=result.stocks.filter(row=>(!search||row.code.includes(search)||String(row.name||'').includes(search))&&(category==='all'||category==='missing'&&row.missing.length>0||category==='error'&&!!row.error||category==='metadata'&&row.metadataState==='not_audited'||category==='prices_complete'&&!row.error&&!row.missing.length));
    return {id:result.id,total:rows.length,offset,limit,rows:rows.slice(offset,offset+limit)};
  }
  function start(input){
    const query=validateGapQuery(input);if(worker)return summary();
    const id=crypto.randomUUID();state={state:'running',id,query,processed:0,total:0,startedAt:new Date().toISOString()};
    let active;try{active=workerFactory(new URL('./gap-audit-worker.mjs',import.meta.url),{execArgv:[],workerData:{kind:'gap-audit',projectRoot,query,id}});}catch(error){state={...state,state:'failed',error:error.message};throw error;}worker=active;
    active.on('message',message=>{
      if(worker!==active)return;
      if(message.type==='progress')state={...state,...message.progress};
      if(message.type==='failure')state={...state,state:'failed',error:message.message};
      if(message.type==='result'){
        const saved=message.result;if(saved.id!==id||!saved.checks?.publicationStable||!saved.checks?.metadataStable||!saved.checks?.matrixAccounting){state={...state,state:'failed',error:'检查期间数据版本变化或计数不一致，请重新审计'};return;}
        try{fs.mkdirSync(storageRoot,{recursive:true});const payload=JSON.stringify(saved),archive=path.join(storageRoot,id+'.json'),temp=path.join(storageRoot,id+'.tmp');fs.writeFileSync(archive,payload,{flag:'wx'});fs.writeFileSync(temp,payload);fs.renameSync(temp,latest);result=saved;state={state:'ready',id,processed:result.stocks.length,total:result.stocks.length,finishedAt:result.finishedAt};}catch(error){state={...state,state:'failed',error:error.message};}
      }
    });
    active.on('error',error=>{if(worker===active)state={...state,state:'failed',error:error.message};});
    active.on('exit',code=>{if(worker!==active)return;worker=null;if(state.state==='running')state={...state,state:'failed',error:'审计未保存结果即退出：'+code};});
    return summary();
  }
  return {summary,detail,start};
}
