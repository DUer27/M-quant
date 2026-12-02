import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {matchesHistoricalDailyPool} from './stock-library.mjs';

export function createTdxHistory({projectRoot, python, busy = () => false, now = () => new Date(), spawnProcess = spawn, setTimer = setTimeout, clearTimer = clearTimeout}) {
  const runtime = join(projectRoot, 'outputs/live-market-data/tdx-history');
  const read = path => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) : null;
  const atomic = (path, value) => { mkdirSync(runtime, {recursive:true}); const temp = path + '.' + randomUUID() + '.tmp'; writeFileSync(temp, JSON.stringify(value,null,2)); renameSync(temp,path); };
  const library = () => {
    const lib = read(join(projectRoot, 'platform/quant-factor-platform/config/stock-library.json'));
    const stocks = lib?.stocks?.filter(s => s.daily).map(({code,name}) => ({code,name}));
    if (!Number.isInteger(lib?.version) || !stocks?.length || stocks.length > 50 || stocks.some(s => !/^(00|30|60)\d{4}$/.test(s.code)) || new Set(stocks.map(s=>s.code)).size !== stocks.length) throw Error('当前日线股票池无效');
    return {version:lib.version, stocks,full:lib};
  };
  let active = null;
  function status() {
    const lib = library(), control = read(join(runtime,'control.json')), saved = read(join(runtime,'latest.json'));
    const matching = !control || saved?.request_id === control.request_id;
    const report = matching ? saved : null;
    const age = control ? (now() - Date.parse(control.started_at)) / 1000 : Infinity;
    const waiting = !!active || control?.state === 'running' && age >= 0 && age < 330;
    const aligned = !!report && matchesHistoricalDailyPool(projectRoot,lib.full,report.pool_version) && JSON.stringify(report.stocks?.map(s=>s.code)) === JSON.stringify(lib.stocks.map(s=>s.code));
    const state = waiting ? 'running' : control?.state === 'failed' ? 'failed' : control?.state === 'running' || report?.state === 'running' ? 'interrupted' : report && !aligned ? 'configuration_changed' : report?.state || 'not_started';
    const compact = report ? {...report, attempts:report.attempts?.map(({raw,...item})=>item)} : null;
    return {state, active:waiting, pool_version:lib.version, stocks:lib.stocks, current_config:aligned, reused_history_version:aligned&&report.pool_version!==lib.version?report.pool_version:null, automatic_enabled:false, requested_count:250,
      can_start:!waiting && !busy() && age >= 60, report:compact, error:control?.error || null,
      note:'仅手动日线同步，每批最多5只，目标每股最近250根。不会改变原网络采集开关或通达信3股报价试验名单。'};
  }
  function start({expected_library_version} = {}) {
    const lib=library();
    if(expected_library_version !== lib.version) throw Error('股票库版本已变化，请重新加载');
    const prior=status(); if(!prior.can_start) return {accepted:false,reason:'通达信已有任务或仍在60秒冷却期，请稍后再试'};
    const requestId=randomUUID(), control={request_id:requestId,state:'running',started_at:now().toISOString(),pool_version:lib.version,error:null};
    const snapshot={request_id:requestId,pool_version:lib.version,stocks:lib.stocks,count:250,batch_size:5,deadline_seconds:300,request_timeout_seconds:40};
    const path=join(runtime,'snapshot-'+requestId+'.json');atomic(path,snapshot);atomic(join(runtime,'control.json'),control);
    const task={child:null,timer:null,error:null};active=task;
    const finish=code=>{
      if(active !== task)return;clearTimer(task.timer);
      let r;try{r=read(join(runtime,'latest.json'));}catch{}
      const completed=r?.request_id===requestId && r.state!=='running';
      control.state=code===0 && completed && !task.error?'completed':'failed';control.finished_at=now().toISOString();control.error=task.error || (completed?null:'同步未生成完整报告');atomic(join(runtime,'control.json'),control);active=null;
    };
    try {
      const child=spawnProcess(python,[join(projectRoot,'tools/tdx_history_sync.py'),'--snapshot',path,'--runtime',runtime],{cwd:projectRoot,windowsHide:true,stdio:['ignore','ignore','pipe']});task.child=child;
      child.stderr?.on('data',()=>{});
      child.once('error',e=>{task.error='无法启动日线同步：'+e.message;finish(1);});child.once('close',finish);
      task.timer=setTimer(()=>{if(active===task){task.error='日线同步超过330秒，已请求终止；客户端下载可能仍在继续，请稍后检查后重试';child.kill();}},330000);task.timer?.unref?.();
      return {accepted:true,request_id:requestId,reason:`已开始${lib.stocks.length}只通达信日线同步`};
    }catch(e){task.error=e.message;finish(1);return{accepted:false,reason:e.message};}
  }
  return {status,start,isBusy:()=>status().active};
}
