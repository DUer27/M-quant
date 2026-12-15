import {warehouseReaders,warehousePath} from './warehouse-paths.mjs';
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {parentPort,Worker,workerData} from 'node:worker_threads';

const script=fileURLToPath(new URL('../../tools/warehouse_catalog.py',import.meta.url));
const interval=15*60*1000;
const kinds=['bars','quotes','finance','reference','factor','strategy','backtest','archive','other'];
const groupSQL=' FROM files f LEFT JOIN labels l USING(folder,kind) ';
const effective='coalesce(l.assigned,f.kind)';
const dbPath=root=>warehousePath(root,'warehouse','catalog.sqlite');

async function query(root,action,params){
  if(!existsSync(dbPath(root)))return {groups:[],scans:[],files:[]};
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(dbPath(root),{readOnly:action!=='label'});
  try{
    db.exec('PRAGMA busy_timeout=1000');
    const {folder,kind,assigned}=params;
    if(action==='label'){
      if(!kinds.includes(kind)||typeof folder!=='string'||!db.prepare('SELECT 1 FROM files WHERE folder=? AND kind=? LIMIT 1').get(folder,kind))throw Error('数据集不存在');
      if(assigned==='auto')db.prepare('DELETE FROM labels WHERE folder=? AND kind=?').run(folder,kind);
      else if(kinds.includes(assigned))db.prepare('INSERT OR REPLACE INTO labels VALUES(?,?,?)').run(folder,kind,assigned);
      else throw Error('分类不存在');
    }
    db.exec('BEGIN');
    const scans=db.prepare('SELECT * FROM scans ORDER BY id DESC LIMIT 10').all();
    const ix=scans[0]?.id||0;
    if(action==='files'){
      const where=[],args=[];
      if(folder){where.push('f.folder=? AND f.kind=?');args.push(folder,kind);}
      if(params.type){where.push(effective+'=?');args.push(params.type);}
      if(params.q){where.push('instr(lower(path),lower(?))>0');args.push(String(params.q).slice(0,120));}
      const states={missing:'missing IS NOT NULL',added:'first='+ix+' AND missing IS NULL',changed:'changed='+ix+' AND first<>'+ix+' AND missing IS NULL'};
      where.push(Object.hasOwn(states,params.state)?states[params.state]:'missing IS NULL');
      const from=groupSQL+' WHERE '+where.join(' AND ');
      const offset=Math.max(0,Math.min(1e7,parseInt(params.offset)||0));
      const files=db.prepare('SELECT path,bytes,mtime,ext,missing,first,changed,f.folder,f.kind,'+effective+' AS category'+from+
        ' ORDER BY mtime DESC,path LIMIT 30 OFFSET ?').all(...args,offset);
      return {files,offset,total:db.prepare('SELECT COUNT(*) AS n'+from).get(...args).n};
    }
    const groups=db.prepare('SELECT f.folder,f.kind,l.assigned,'+effective+' AS category, '+
      'SUM(missing IS NULL) AS count,SUM(missing IS NOT NULL) AS missing,'+
      'SUM(CASE WHEN missing IS NULL THEN bytes ELSE 0 END) AS bytes,MAX(CASE WHEN missing IS NULL THEN mtime END) AS latest,'+
      'SUM(first=? AND missing IS NULL) AS added, SUM(changed=? AND first<>? AND missing IS NULL) AS changed,'+
      'GROUP_CONCAT(DISTINCT ext) AS formats'+groupSQL+' GROUP BY f.folder,f.kind ORDER BY bytes DESC,f.folder').all(ix,ix,ix);
    return {groups,scans};
  }finally{db.close();}
}
if(workerData?.role==='catalog-query'){
  try{parentPort.postMessage({data:await query(workerData.root,workerData.action,workerData.params)});}
  catch{parentPort.postMessage({error:'仓库索引暂不可用，请稍后重试或重新检测。'});}
}
export function createWarehouse({projectRoot,pythonExecutable,sendJson,readJsonBody}){
  let active=null,timer,lastError='',progress=0,nextAt=null,reading;
  const usage=new Map(),supply=new Map();
  // Provider receipts are independent from HTTP hits (status, rejected requests, etc.).
  // Group by server-defined operation and source, never by account, symbol, or version.
  function supplied(name,source,version=null){
    const key=name+'|'+source;
    supply.set(key,{name,source,version,count:(supply.get(key)?.count||0)+1,last:Date.now()});
  }
  function access(pathname){
    const key=pathname.startsWith('/financial-api/')?'财务数据':pathname.startsWith('/paper/api/')?'模拟盘':pathname.startsWith('/market-center/api/')?'行情中心':
      pathname.startsWith('/position-stress-api/')?'仓位压力测试':pathname.includes('backtest')?'回测':/research|factor|strategy|mapping/.test(pathname)?'研究与策略':
      pathname.includes('market')?'数据采集':'其他接口';
    usage.set(key,{name:key,count:(usage.get(key)?.count||0)+1,last:Date.now()});
  }
  function scan(){
    if(active)return active;
    lastError='';progress=0;
    active=new Promise(resolve=>{
      const child=spawn(pythonExecutable,['-B',script,projectRoot],{windowsHide:true,stdio:['ignore','pipe','ignore']});
      let buffer='';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data',chunk=>{
        const lines=(buffer+chunk).split('\n');buffer=lines.pop();
        for(const line of lines)try{progress=JSON.parse(line).files;}catch{}
      });
      const timeout=setTimeout(()=>child.kill(),600000);
      child.on('error',()=>{lastError='无法启动仓库检测，请检查项目 Python 环境。';});
      child.once('close',code=>{
        clearTimeout(timeout);
        if(code!==0&&!lastError)lastError='检测未完成，已保留上轮索引。请检查目录权限和磁盘空间。';
        resolve(code===0);
      });
    }).finally(()=>{active=null;reading=null;});
    return active;
  }
  function read(action='summary',params={}){
    if(action==='summary'&&reading)return reading;
    if(action==='label')reading=null;
    const result=new Promise((resolve,reject)=>{
      const w=new Worker(new URL(import.meta.url),{execArgv:['--no-warnings'],workerData:{role:'catalog-query',root:projectRoot,action,params}});
      w.once('message',m=>m.error?reject(Error(m.error)):resolve(m.data));
      w.once('error',reject);
      w.once('exit',()=>reject(Error('仓库查询中断')));
    });
    if(action==='summary'){
      reading=result;
      result.catch(()=>{if(reading===result)reading=null;});
    }
    return result;
  }
  const state=()=>({running:Boolean(active),progress,lastError,nextAt,usage:[...usage.values()],supply:[...supply.values()]});
  function start(){
    if(timer)return;
    const run=()=>{nextAt=Date.now()+interval;void scan();};
    run();timer=setInterval(run,interval);timer.unref();
  }
  async function handle(req,res,path){
    const action=path.slice('/api/warehouse/'.length);
    try{
      if(req.method==='GET'&&['summary','files','state'].includes(action)){
        const params=Object.fromEntries(new URL(req.url,'http://localhost').searchParams);
        sendJson(res,{...(action==='state'?{}:await read(action,params)),...state()});
      }else if(req.method==='POST'&&['scan','label'].includes(action)){
        if(req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host){sendJson(res,{error:'请在平台内操作'},403);return true;}
        if(action==='scan'){void scan();sendJson(res,state(),202);}
        else if(active)sendJson(res,{error:'检测中，请完成后再修改分类。'},409);
        else sendJson(res,{...await read('label',await readJsonBody(req)),...state()});
      }else sendJson(res,{error:'仓库操作不存在'},404);
    }catch{sendJson(res,{error:'索引繁忙或查询无效，请检查分类后重试。'},409);}
    return true;
  }
  async function dispatchRead(req,res,path,deliver){
    const prefix='/api/warehouse/read/';
    if(path.startsWith(prefix)){
      const key=path.slice(prefix.length);
      if(!Object.hasOwn(warehouseReaders,key)){sendJson(res,{error:'数据源未登记'},404);return;}
      path=warehouseReaders[key];
      req.url=path+new URL(req.url,'http://localhost').search;
    }
    access(path);
    return deliver(req,res,path);
  }
  return {dispatchRead,supplied,read,scan,start,state,handle,stop(){clearInterval(timer);timer=null;nextAt=null;}};
}
