import {existsSync,readFileSync,writeFileSync,renameSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

// No TDX controller, client, cache, or automatic collector is used by this lane.
export function createIndependentDaily({projectRoot,python,now=()=>new Date(),spawnProcess=spawn,setTimer=setTimeout,clearTimer=clearTimeout}) {
  const runtime=join(projectRoot,'outputs/live-market-data/providers/sina/daily-raw');
  const worker=fileURLToPath(new URL('../../tools/paper_daily_fetch.py',import.meta.url));
  const read=p=>existsSync(p)?JSON.parse(readFileSync(p,'utf8').replace(/^\uFEFF/,'')):null;
  const write=(p,v)=>{mkdirSync(runtime,{recursive:true});const temp=p+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(v,null,2));renameSync(temp,p);};
  const pool=()=>{const lib=read(join(projectRoot,'platform/quant-factor-platform/config/stock-library.json')),stocks=lib?.stocks?.filter(s=>s.daily||s.quote).map(({code,name})=>({code,name}));if(!Number.isInteger(lib?.version)||!stocks?.length||stocks.length>150||stocks.some(s=>!/^(00|30|60)\d{4}$/.test(s.code)))throw Error('新浪独立日线名单无效');return {version:lib.version,stocks};};
  let active=null;
  function status() {
    const cfg=pool(),control=read(join(runtime,'control.json')),saved=read(join(runtime,'latest.json'));let receipt=null;try{receipt=read(join(runtime,'bundled-history.json'));}catch{}
    const report=saved&&(!control||saved.request_id===control.request_id)?saved:null;
    const age=control?(now()-Date.parse(control.started_at))/1000:Infinity;
    const waiting=!!active||control?.state==='running'&&age>=0&&age<370;
    const bundled=!!report&&receipt?.schema==='mquant.bundled-history-receipt.v1'&&typeof report.run_id==='string'&&report.run_id===receipt.source_run_id&&!control;
    return {source:'sina-daily',state:waiting?'running':control?.state==='failed'?'failed':control?.state==='running'?'interrupted':bundled?'bundled_history':report?.state||'not_started',active:waiting,can_start:!waiting&&age>=5,
      run:report?.run_id||null,coverage:report?.coverage||null,error:control?.error||report?.error||null,finished_at:report?.finished_at||null,pool_version:cfg.version,automatic_enabled:false,
      note:(bundled?'已使用随版本提供的历史包，数据日期'+(receipt.as_of_dates||[]).join('、')+'；这不是本轮联网获取。':'')+'新浪不复权历史日线，覆盖已选日线及报价股票，共'+cfg.stocks.length+'只；无需通达信。仅手动获取今天之前的数据，每股250根，2个并发，总时限6分钟。失败保留该来源上次成功数据。'};
  }
  function start({expected_library_version,codes}={}) {
    const cfg=pool();if(expected_library_version!==cfg.version)throw Error('股票库版本已变化，请刷新后重试');
    if(codes!==undefined&&(!Array.isArray(codes)||!codes.length||codes.length>150||new Set(codes).size!==codes.length||codes.some(c=>typeof c!=='string'||!cfg.stocks.some(s=>s.code===c))))throw Error('请选择当前新浪日线名单内不重复的股票');
    if(!status().can_start)return {accepted:false,reason:'独立日线任务运行中或处于短暂冷却，请稍后重试'};
    const stocks=codes?cfg.stocks.filter(s=>codes.includes(s.code)):cfg.stocks,request_id=randomUUID();
    const control={request_id,state:'running',started_at:now().toISOString(),error:null},snapshot={request_id,pool_version:cfg.version,stocks,count:250,budget_seconds:340,stock_timeout_seconds:35,workers:2};
    const snapshotPath=join(runtime,'snapshot-'+request_id+'.json');write(snapshotPath,snapshot);write(join(runtime,'control.json'),control);
    const task={child:null,timer:null,error:null};active=task;
    const finish=code=>{if(active!==task)return;clearTimer(task.timer);let report;try{report=read(join(runtime,'latest.json'));}catch{}const complete=report?.request_id===request_id&&report?.state!=='running';control.state=code===0&&complete&&!task.error?'completed':'failed';control.error=task.error||(!complete?'任务未生成完整报告，保留之前的缓存':null);control.finished_at=now().toISOString();write(join(runtime,'control.json'),control);active=null;};
    try{task.child=spawnProcess(python,[worker,'--snapshot',snapshotPath,'--runtime',runtime],{cwd:projectRoot,windowsHide:true,stdio:['ignore','ignore','pipe']});task.child.stderr?.on('data',()=>{});task.child.once('error',e=>{task.error='无法启动独立日线任务：'+e.message;finish(1);});task.child.once('close',finish);task.timer=setTimer(()=>{if(active===task){task.error='独立日线任务超过6分钟，已停止等待；原缓存保留';task.child.kill();}},360000);task.timer?.unref?.();return {accepted:true,request_id,reason:'已开始'+stocks.length+'只新浪独立不复权日线获取；不会调用通达信或改写前复权缓存'};}catch(e){task.error=e.message;finish(1);return {accepted:false,reason:e.message};}
  }
  return {status,start};
}
