import {existsSync,readFileSync,mkdirSync,writeFileSync,renameSync,openSync,closeSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {expectedDailyDate} from './market-data.mjs';
import {readDailyCompletion} from './daily-completion.mjs';

const read=(path,fallback={})=>{try{return JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));}catch{return fallback;}};
const atomic=(path,data)=>{mkdirSync(join(path,'..'),{recursive:true});const tmp=path+'.'+randomUUID()+'.tmp';writeFileSync(tmp,JSON.stringify(data,null,2)+'\n');renameSync(tmp,path);};
const alive=pid=>{if(!Number.isInteger(pid)||pid<=0)return false;try{process.kill(pid,0);return true;}catch(error){return error.code==='EPERM';}};
const local=now=>Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(now).map(p=>[p.type,p.value]));

export function createAllMarketData({projectRoot,platformRoot,python,now=()=>new Date(),spawnProcess=spawn,isAlive=alive,onCompleted=()=>{}}={}){
  const configPath=join(platformRoot,'config/all-market-data.json');
  const base=process.env.M_QUANT_MARKET_DATA_DIR||join(projectRoot,'outputs/live-market-data');
  const directory=join(base,'all-market-daily'),statusPath=join(directory,'status.json'),schedulerPath=join(directory,'scheduler.json');
  let child=null,syncedRun=null;
  const config=()=>read(configPath,{enabled:false,schedule_time:'18:30',completed_bar_after:'16:30',retry_interval_minutes:30,max_auto_attempts_per_day:3});
  function expected(){const dates=read(join(directory,'calendar.json'),read(join(base,'calendar.json'),{dates:[]})).dates||[];return expectedDailyDate(dates,now(),config().completed_bar_after);}
  function running(){return !!child||isAlive(read(join(directory,'worker-lock.json')).pid);}
  function status(){
    const cfg=config(),raw=read(statusPath,{state:'not_started',coverage:{},message:'等待首次全A检查'}),active=running(),target=expected();
    let state=active?'running':['preparing','running'].includes(raw.state)?'interrupted':raw.state;
    if(state==='ready'&&(!target||raw.checked_date!==target))state='stale';
    const incremental=cfg.mode==='unified-incremental';
    const stages=cfg.stage_sizes||[50,100,500,1000,0],stage=raw.stage_index||0,nextSize=stages[stage+1],expansionSize=stage+1<stages.length?Math.min(nextSize||raw.universe_total||0,raw.universe_total||Infinity):null;
    const canExpand=incremental&&!active&&state==='ready'&&raw.scope_complete===true&&raw.checked_date===target&&raw.universe_review?.complete===true&&expansionSize>raw.stage_size;
    const initialSize=incremental?(cfg.stage_sizes?.[0]||50):null,poolSize=raw.stage_size||(incremental?initialSize:null),published=read(join(base,'paper-market/daily-records.json'),null);
    const publishedCount=published?.schema==='mquant.paper-daily-records.v1'&&published.codes&&typeof published.codes==='object'&&!Array.isArray(published.codes)?Object.keys(published.codes).filter(code=>/^\d{6}$/.test(code)).length:0;
    const configuredPolicy={requested_workers:Math.min(3,Math.max(1,cfg.max_workers||2)),global_interval_seconds:Math.max(.6,cfg.source_interval_seconds||.6),canary_required:cfg.adaptive_workers?.canary_stocks||20};
    return {...raw,state,running:active,enabled:cfg.enabled,mode:cfg.mode,schedule_time:cfg.schedule_time,expected_date:target||raw.expected_date,
      last_completed:readDailyCompletion(base),daily_bundle:read(join(base,'daily-bundle/archive-status.json'),null),
      fetch_policy:raw.fetch_policy||{...configuredPolicy,state:active?'next_run':'configured',applied:false,effective_workers:null},next_fetch_policy:configuredPolicy,
      expansion:{initial_size:initialSize,pool_size:poolSize,added_size:initialSize&&poolSize?Math.max(0,poolSize-initialSize):null,published_size:publishedCount,published_target:published?.target||null,published_at:published?.updated_at||null},
      can_expand:canExpand,expansion_size:expansionSize,
      stage_size:raw.stage_size||(incremental?cfg.stage_sizes?.[0]||50:null),successful_days_per_stage:cfg.successful_days_per_stage||3,retry_interval_minutes:cfg.retry_interval_minutes,
      scheduler:read(schedulerPath),scope_note:incremental?'沿用腾讯/新浪接口，收盘后增量更新合并日K；分阶段扩量，未知停牌不填造K线。原始基包与旧账户保留。':'沪深北上市A股；自动刷新新上市名单，保留退市历史。原价按来源隔离保存，停牌或来源缺失单独显示，已有回测报告需另行运行。'};
  }
  function start(source='manual'){
    if(running())return {accepted:false,message:'全A更新已在运行',status:status()};
    if(source==='expand'&&!status().can_expand)throw Error('请先完成最近交易日的当前阶段和完整名单核验，再扩量');
    mkdirSync(directory,{recursive:true});atomic(join(directory,'control.json'),{pause:false,requested_at:now().toISOString()});
    const stamp=now().toISOString(),ownedRun=randomUUID();
    const priorStatus=JSON.stringify(read(statusPath)),priorSchedule=JSON.stringify(read(schedulerPath));
    if(config().mode!=='unified-incremental')atomic(statusPath,{schema:'all-market-daily.v1',state:'preparing',run_id:ownedRun,started_at:stamp,coverage:{},message:'全A更新进程启动中，正在核验交易所名单'});
    const fd=openSync(join(directory,'worker.log'),'a');
    const worker=config().mode==='unified-incremental'?'unified_daily_update.py':'all_market_daily.py';
    try{child=spawnProcess(python,[join(projectRoot,'tools',worker),'--root',projectRoot,...(source==='automatic'&&worker==='unified_daily_update.py'?['--automatic']:[]),...(source==='expand'?['--expand-stage']:[])],{cwd:projectRoot,detached:true,windowsHide:true,stdio:['ignore',fd,fd],env:{...process.env,PYTHONIOENCODING:'utf-8',PYTHONDONTWRITEBYTECODE:'1'}});}
    catch(error){atomic(statusPath,{state:'failed',message:'全A更新启动失败：'+error.message,finished_at:now().toISOString()});throw error;}
    finally{closeSync(fd);}
    const launched=child;
    launched.once('error',error=>{if(child===launched)child=null;atomic(statusPath,{state:'failed',message:'全A更新启动失败：'+error.message,finished_at:now().toISOString()});});
    launched.once('close',code=>{
      if(child===launched)child=null;const raw=read(statusPath);if(running())return;
      if(['preparing','running'].includes(raw.state))atomic(statusPath,{...raw,state:'interrupted',finished_at:now().toISOString(),message:`全A更新进程退出（${code}），已完成文件保留，等待重试`});
      else if(code!==0&&JSON.stringify(raw)===priorStatus)atomic(statusPath,{...raw,state:'failed',scope_complete:false,finished_at:now().toISOString(),message:`日更进程未能启动或提前退出（${code}），请查看worker.log`});
      if(source==='automatic'&&worker==='unified_daily_update.py'&&code!==0&&JSON.stringify(read(schedulerPath))===priorSchedule){
        const cfg=config(),parts=local(now()),key=`${parts.year}-${parts.month}-${parts.day}:`+(expected()||'calendar'),saved=read(schedulerPath);
        atomic(schedulerPath,{key,attempts:saved.key===key?(saved.attempts||0)+1:1,last_started_at:stamp,next_retry_at:new Date(now().getTime()+cfg.retry_interval_minutes*60000).toISOString()});
      }
      if(['ready','partial'].includes(read(statusPath).state))try{onCompleted();}catch(error){console.error('[all-market-daily archive]',error.message);}
    });
    launched.unref?.();
    return {accepted:true,source,message:worker==='unified_daily_update.py'?'收盘后日K当前阶段更新已启动':'沪深北全部A股日线更新已启动',status:status()};
  }
  function setEnabled(enabled){if(typeof enabled!=='boolean')throw Error('enabled必须为布尔值');atomic(configPath,{...config(),enabled});return status();}
  function pause(){atomic(join(directory,'control.json'),{pause:true,requested_at:now().toISOString()});setEnabled(false);return {message:'全A自动更新已暂停，当前请求结束后保留进度',status:status()};}
  function tick(){
    const cfg=config();if(!cfg.enabled||running())return;
    if(isAlive(read(join(base,'history-backfill/worker-lock.json')).pid))return;
    const parts=local(now()),day=`${parts.year}-${parts.month}-${parts.day}`,clock=`${parts.hour}:${parts.minute}`;
    const weekday=new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Shanghai',weekday:'short'}).format(now());
    if(!['Sat','Sun'].includes(weekday)&&clock>='09:15'&&clock<cfg.completed_bar_after)return;
    const target=expected();if(target===day&&clock<cfg.schedule_time)return;
    const raw=read(statusPath);if(target&&raw.checked_date===target&&raw.state==='ready'&&(cfg.mode==='unified-incremental'?raw.scope_complete:raw.universe_complete))return;
    const key=day+':'+(target||'calendar'),saved=read(schedulerPath);
    if(saved.key===key&&((saved.attempts||0)>=cfg.max_auto_attempts_per_day||Date.parse(saved.next_retry_at)>now().getTime()))return;
    if(cfg.mode!=='unified-incremental')atomic(schedulerPath,{key,attempts:saved.key===key?(saved.attempts||0)+1:1,last_started_at:now().toISOString(),next_retry_at:new Date(now().getTime()+cfg.retry_interval_minutes*60000).toISOString()});
    start('automatic');
  }
  function syncCatalog(catalog){
    const task=status(),revision=task.run_id+'|'+task.finished_at;
    if(task.running||!['ready','partial'].includes(task.state)||!task.finished_at||syncedRun===revision)return false;
    const inventory=catalog.status();if(inventory.job.state==='running')return false;
    if(!inventory.audit||inventory.audit.scope!=='local'||!inventory.audit.started_at||Date.parse(inventory.audit.started_at)<Date.parse(task.finished_at))catalog.start({scope:'local',expected_version:inventory.config.version});
    syncedRun=revision;return true;
  }
  function schedule(){const safe=()=>{try{tick();}catch(error){console.error('[all-market-daily]',error.message);}};const first=setTimeout(safe,15000),timer=setInterval(safe,60000);first.unref();timer.unref();return()=>{clearTimeout(first);clearInterval(timer);};}
  return {status,start,tick,schedule,setEnabled,pause,syncCatalog};
}
