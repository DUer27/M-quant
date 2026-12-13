import {readFileSync,writeFileSync,mkdirSync,renameSync,unlinkSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';

const chinaDay=now=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(now);
const read=path=>{try{return JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));}catch{return null;}};
const demand=(ok,message)=>{if(!ok)throw Error(message);};
const stamp=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?\+08:00$/.test(value)&&Number.isFinite(Date.parse(value));

export function validateIntradayObservation(value,{code,provider,now=new Date()}={}) {
  demand(value?.schema==='paper.intraday-observation.v1'&&value.code===code&&value.provider===provider&&value.source===provider+'.minute'&&value.adjust==='none','分钟来源或股票代码不符');
  demand(stamp(value.receivedAt)&&Date.parse(value.receivedAt)<=+now+5000&&value.receivedAt.slice(0,10)===chinaDay(now),'分钟接收日期不是今日');
  demand(Array.isArray(value.rows)&&value.rows.length>0&&value.rows.length<=242,'今日分钟条数无效');
  let previous='';
  for(const row of value.rows){
    const hhmm=row.time?.slice(11,16);
    demand(stamp(row.time)&&row.time.slice(0,10)===chinaDay(now)&&row.time.slice(17,19)==='00'&&row.time>previous&&Date.parse(row.time)<=Math.min(+now,Date.parse(value.receivedAt))+5000&&(hhmm>='09:30'&&hhmm<='11:30'||hhmm>='13:00'&&hhmm<='15:00'),'分钟时间重复、乱序或不是今日交易时段');
    const prices=[row.open,row.high,row.low,row.close];
    demand(prices.every(v=>typeof v==='number'&&Number.isFinite(v)&&v>0)&&row.high>=Math.max(row.open,row.close,row.low)&&row.low<=Math.min(row.open,row.close),'分钟OHLC无效');
    demand(typeof row.volume_shares==='number'&&Number.isFinite(row.volume_shares)&&row.volume_shares>=0&&typeof row.amount_yuan==='number'&&Number.isFinite(row.amount_yuan)&&row.amount_yuan>=0,'分钟量额无效');
    previous=row.time;
  }
  demand(value.sourceTime===previous,'分钟尾部时刻不符');
  return {...value,closureVerified:false,rows:value.rows.map(row=>({...row,closure_verified:false}))};
}

function runWorker({python,worker,code,provider,projectRoot,signal}) {
  return new Promise((resolve,reject)=>{
    let done=false,output='',timer,child;
    const abort=()=>{child?.kill();finish(Error('分钟采集已取消'));};
    const finish=(error,value)=>{if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);error?reject(error):resolve(value);};
    if(signal?.aborted){finish(Error('分钟采集已取消'));return;}
    try{child=spawn(python,[worker,'--code',code,'--provider',provider],{cwd:projectRoot,windowsHide:true,stdio:['ignore','pipe','ignore']});}
    catch{finish(Error('无法启动分钟获取，请检查后端Python环境'));return;}
    signal?.addEventListener('abort',abort,{once:true});
    child.stdout.on('data',chunk=>{output+=chunk;if(output.length>1024*1024){child.kill();finish(Error('分钟响应超出限制'));}});
    child.once('error',()=>finish(Error('无法启动分钟获取，请检查后端Python环境')));
    child.once('close',code=>{try{const value=JSON.parse(output);if(code!==0||value.error)throw Error('所选来源未返回可验证的今日分钟数据，请稍后或换来源重试');finish(null,value);}catch(error){finish(error);}});
    timer=setTimeout(()=>{child.kill();finish(Error('分钟请求超过18秒，已停止等待'));},18000);timer.unref?.();
  });
}

// This observation lane owns only its provider cache. Never joins today's data to a replay.
export function createPaperIntraday({projectRoot,python,now=()=>new Date(),fetchMinute=runWorker,accountScoped=false}={}) {
  const runtime=join(projectRoot,'outputs/live-market-data/providers',accountScoped?'paper-linked-minutes':'paper-intraday'),tasks=new Map(),states=new Map();
  const worker=fileURLToPath(new URL('../../tools/paper_intraday_fetch.py',import.meta.url));
  const identity=(code,provider)=>{
    const library=read(join(projectRoot,'platform/quant-factor-platform/config/stock-library.json'));
    demand(typeof code==='string'&&/^(00|30|60)\d{4}$/.test(code)&&(accountScoped||library?.stocks?.some(s=>s.code===code)),'请选择股票管理库中有效的沪深股票');
    demand(['sina','eastmoney'].includes(provider),'请选择新浪或东方财富分钟来源');return code+'-'+provider;
  };
  const cachePath=(code,provider)=>join(runtime,provider,code+'.json');
  function cached(code,provider){
    let best=null;const own=read(cachePath(code,provider)),shared=read(join(projectRoot,'outputs/live-market-data/intraday-trial/minute-cache',code+'.json'));
    const candidates=[own];
    if(shared?.data?.source===provider+'.minute')candidates.push({schema:'paper.intraday-observation.v1',code,provider,source:shared.data.source,adjust:shared.data.adjust,receivedAt:shared.received_at,sourceTime:shared.data.source_time,rows:shared.data.rows});
    for(const value of candidates)try{const valid=validateIntradayObservation(value,{code,provider,now:now()});if(!best||valid.sourceTime>best.sourceTime||valid.sourceTime===best.sourceTime&&valid.receivedAt>best.receivedAt)best=valid;}catch{}
    return best;
  }
  function status(code,provider='sina'){
    const key=identity(code,provider),data=cached(code,provider),state=states.get(key),stamp=now();
    return {code,provider,day:chinaDay(stamp),state:tasks.has(key)?'running':state?.error?'failed':data?'available':'not_ready',data,error:state?.error||null,canRefresh:!tasks.has(key)&&+stamp>=(state?.nextAt||0),nextAllowedAt:state?.nextAt?new Date(state.nextAt).toISOString():null,ageSeconds:data?Math.max(0,Math.round((stamp-Date.parse(data.sourceTime))/1000)):null,note:'今日分钟观察；时间以来源为准，闭合未验证，不参与历史回放或账户撮合。'};
  }
  async function refresh(code,provider='sina',{signal}={}){
    const key=identity(code,provider);
    if(signal?.aborted)throw Error('分钟采集已取消');
    if(tasks.has(key))return tasks.get(key);
    const previous=cached(code,provider),state=states.get(key);
    if(+now()<(state?.nextAt||0)||previous&&+now()-Date.parse(previous.receivedAt)<30000)return status(code,provider);
    if(tasks.size>=(accountScoped?4:2))return {...status(code,provider),state:'busy',error:'分钟采集并发已满，请稍后重试'};
    const task=Promise.resolve().then(async()=>{
      try{
        const value=validateIntradayObservation(await fetchMinute({python,worker,projectRoot,code,provider,signal}),{code,provider,now:now()}),current=cached(code,provider);
        demand(!signal?.aborted,'分钟采集已取消');
        demand(!current||value.sourceTime>=current.sourceTime,'来源时间倒退，保留最近成功的今日数据');
        const path=cachePath(code,provider);mkdirSync(join(path,'..'),{recursive:true});const temp=path+'.'+randomUUID()+'.tmp';try{writeFileSync(temp,JSON.stringify(value));renameSync(temp,path);}finally{if(existsSync(temp))unlinkSync(temp);}
        states.set(key,{error:null,nextAt:+now()+30000});
      }catch(error){if(!signal?.aborted)states.set(key,{error:error.message,nextAt:+now()+60000});}
      finally{tasks.delete(key);}
      return status(code,provider);
    });tasks.set(key,task);return task;
  }
  return {status,refresh};
}
