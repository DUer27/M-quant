import {existsSync,readFileSync,mkdirSync,writeFileSync,renameSync,openSync,closeSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';

const fail=(message,status=400)=>Object.assign(Error(message),{status});
const read=(path,fallback={})=>{try{return JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));}catch{return fallback;}};
function atomic(path,data){mkdirSync(join(path,'..'),{recursive:true});const tmp=path+'.'+randomUUID()+'.tmp';writeFileSync(tmp,JSON.stringify(data,null,2)+'\n');renameSync(tmp,path);}
const alive=pid=>{if(!Number.isInteger(pid)||pid<=0)return false;try{process.kill(pid,0);return true;}catch(error){return error.code==='EPERM';}};
function defaultPython(){
  const candidates=[process.env.PYTHON,process.env.LOCALAPPDATA&&join(process.env.LOCALAPPDATA,'Programs/Python/Python313/python.exe')].filter(Boolean);
  return candidates.find(path=>existsSync(path))||(process.platform==='win32'?'python':'python3');
}
function launchWorker(python,args,options,onError){
  const fd=openSync(options.logPath,'a');let child;
  try{child=spawn(python,args,{cwd:options.cwd,detached:true,windowsHide:true,stdio:['ignore',fd,fd]});}finally{closeSync(fd);}
  child.once('error',onError);child.unref();return child;
}
export function createHistoryBackfill({projectRoot,runtimeDir,python=defaultPython(),now=()=>new Date(),isAlive=alive,launch=launchWorker}={}){
  const base=runtimeDir||process.env.M_QUANT_MARKET_DATA_DIR||join(projectRoot,'outputs/live-market-data');
  const directory=join(base,'history-backfill'),statusPath=join(directory,'status.json'),controlPath=join(directory,'control.json'),lockPath=join(directory,'worker-lock.json');
  let launchingAt=0,launchedPid=null,launchError=null,syncedRun=null;
  function status(){
    const raw=read(statusPath,{state:'not_started',total:0,processed:0,downloaded:0,failed:0,rows:0,years:{},message:'尚未启动2009年以来的真实日线补采。'}),lock=read(lockPath);
    const launching=Boolean(launchingAt&&now().getTime()-launchingAt<30000&&!launchError);
    const running=isAlive(lock.pid)||launching&&(!launchedPid||isAlive(launchedPid));
    if(isAlive(lock.pid)&&lock.run_id&&lock.run_id===raw.run_id){launchingAt=0;launchedPid=null;}
    const activeStates=['running','preparing','pausing','verifying'];
    const state=launchError&&!running?'failed':running?(read(controlPath).pause?'pausing':launching&&!isAlive(lock.pid)?'preparing':activeStates.includes(raw.state)?raw.state:'preparing'):activeStates.includes(raw.state)?'interrupted':raw.state;
    const verified=read(join(directory,'coverage-summary.json'),null);
    return {...raw,state,running,verification:verified?.run_id===raw.run_id?verified:null,active:running?raw.active||[]:[],percent:raw.total?Math.min(100,Math.floor(raw.processed/raw.total*1000)/10):0,message:launchError&&!running?launchError:state==='interrupted'?'补采进程已中断，已完成档案保留，可继续。':state==='preparing'?'补采进程已启动，正在核验证券主表与交易日历。':raw.message,
      requested_start:'2009-01-01',requested_end:'2026-12-31',backtest_eligible:false,archive_path:join(base,'history-archive'),
      note:'原价日线按来源保存；上市前和停牌缺口不填造。下载成功仍需核验起止、历史状态和公司行动，不代表分钟历史或正式回测已就绪。'};
  }
  function pause(){
    if(!status().running)return {message:'当前没有运行中的历史补采；已完成文件保留。'};
    atomic(controlPath,{pause:true,requested_at:now().toISOString()});
    return {message:'已请求暂停；正在完成的请求退出后保留全部进度。'};
  }
  function resume(){
    if(status().running)throw fail('已有历史补采进程正在运行，请勿重复启动',409);
    const script=join(projectRoot,'tools/history_backfill.py');if(!existsSync(script))throw fail('历史补采脚本不存在',500);
    mkdirSync(directory,{recursive:true});atomic(controlPath,{pause:false,requested_at:now().toISOString()});
    launchError=null;launchingAt=now().getTime();launchedPid=null;
    try{const child=launch(python,[script,'--root',projectRoot,'--workers','3','--interval','0.18','--review-edges'],{cwd:projectRoot,logPath:join(directory,'worker.log')},error=>{launchingAt=0;launchedPid=null;launchError='补采进程启动失败：'+error.message;});launchedPid=child?.pid||null;}
    catch(error){launchingAt=0;launchError='补采进程启动失败：'+error.message;throw fail(launchError,500);}
    return {accepted:true,message:'历史补采已启动；校验并复用已完成文件，只补采未完成或失效项目。'};
  }
  function syncCatalog(catalog){
    const task=status(),revision=task.run_id+'|'+task.finished_at;if(task.running||!['finished','partial'].includes(task.state)||!task.finished_at||syncedRun===revision)return false;
    const inventory=catalog.status();if(inventory.job.state==='running')return false;
    if(!inventory.audit||inventory.audit.scope!=='local'||!inventory.audit.started_at||Date.parse(inventory.audit.started_at)<Date.parse(task.finished_at))catalog.start({scope:'local',expected_version:inventory.config.version});
    syncedRun=revision;return true;
  }
  function report(){
    const task=status(),report=read(join(directory,'coverage-report.json'),null);
    if(task.running||!report||report.run_id!==task.run_id)throw fail('本轮补采尚未结束，或尚未生成文件核验清单',409);
    return {summary:task.verification,failed:report.failed||[],integrity_issues:report.integrity_issues||[],quarantine:report.quarantine||[],nontrading:report.nontrading||[],excluded:(report.excluded||[]).filter(stock=>stock.exclusion?.type),boundary_total:report.boundary_issues?.length||0,boundary_issues:(report.boundary_issues||[]).slice(0,100),backtest_eligible:false};
  }
  return {status,pause,resume,syncCatalog,report};
}
