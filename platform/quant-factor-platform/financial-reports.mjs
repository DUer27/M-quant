import {execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,rename,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {warehousePath} from './warehouse-paths.mjs';

const worker=fileURLToPath(new URL('../../tools/financial_reports.py',import.meta.url));
const execute=promisify(execFile);
async function collect(python,code,dir){
  const {stdout}=await execute(python,['-B',worker,code,dir],{
    timeout:180000,windowsHide:true,env:{...process.env,PYTHONUTF8:'1'}
  });
  return JSON.parse(stdout.trim().split('\n').at(-1));
}
export async function readState(dir){
  try{return JSON.parse(await readFile(join(dir,'state.json'),'utf8'));}
  catch(error){if(error.code==='ENOENT')return {};throw error;}
}
export async function snapshot(dir,meta,audit=false){
  if(!/^[0-9a-f-]{36}$/.test(meta.version))throw Error('版本无效');
  const raw=await readFile(join(dir,meta.version,audit?'audit.json':'verified.json'));
  if(createHash('sha256').update(raw).digest('hex')!==(audit?meta.auditHash:meta.dataHash))throw Error('快照校验失败');
  const data=JSON.parse(raw);
  if(data.version!==meta.version||data.code!==meta.code)throw Error('版本不匹配');
  return data;
}
export function createFinancialReports({projectRoot,pythonExecutable,lookup,sendJson,readJsonBody,supplied,run=collect}){
  let active=null;
  const failures=new Map();
  async function refresh(dir,code,version,previous){
    const folder=join(dir,version);
    if(previous.published&&!previous.published.publishedAt&&previous.attempt?.version===previous.published.version){
      previous.published.publishedAt=previous.attempt.time;
    }
    let state={...previous,attempt:{version,time:new Date().toISOString(),state:'failed'}};
    try{
      await mkdir(folder,{recursive:true});
      const meta=await run(pythonExecutable,code,folder);
      if(meta.error)state.attempt.error=meta.error;
      else{
        if(meta.code!==code||meta.version!==version)throw Error();
        const audit=await snapshot(dir,meta,true),data=await snapshot(dir,meta);
        const dates=audit.audits.filter(a=>a.ok).map(a=>a.date);
        if(!audit.total||meta.total!==audit.audits.length||meta.latest!==audit.audits[0].date||
          JSON.stringify(dates)!==JSON.stringify(meta.dates)||dates.length!==data.records.length||
          data.records.some((r,i)=>r.date!==dates[i]))throw Error();
        state.review=meta;
        const blocked=dates[0]!==meta.latest?'最新一期未通过核验':
          previous.published?.dates.some(date=>!dates.includes(date))?'本轮缺少已发布的历史报告期':'';
        if(blocked)Object.assign(state.attempt,{state:'held',error:blocked});
        else{
          if(previous.published){
            const {code,version,dataHash,collectedAt,publishedAt}=previous.published;
            state.history=[...(previous.history||[]),{code,version,dataHash,collectedAt,publishedAt:publishedAt||(previous.attempt?.version===version?previous.attempt.time:collectedAt)}];
          }
          state.published={...meta,publishedAt:new Date().toISOString()};
          state.attempt.state='published';
        }
      }
    }catch{
      state.attempt.error='采集超时、进程异常或快照校验失败，请检查运行环境后重试';
    }
    state.attempt.time=new Date().toISOString();
    // A single atomic pointer keeps diagnostics and publication consistent on restart.
    const tmp=join(dir,version+'.tmp');
    await writeFile(tmp,JSON.stringify(state));
    await rename(tmp,join(dir,'state.json'));
    failures.delete(code);
    return state;
  }
  // Local collection jobs and the HTTP endpoint share validation, lock and publication.
  async function start(code){
    if(typeof code!=='string'||!/^[036]\d{5}$/.test(code))return {status:400,error:'请输入六位沪深股票代码'};
    if(!lookup(code))return {status:404,error:'股票库未收录该代码'};
    const dir=warehousePath(projectRoot,'financial',code);
    if(active)return {status:409,error:active.code+' 正在采集，请稍后再试'};
    const version=randomUUID();
    active={code,version};
    const done=readState(dir).then(state=>refresh(dir,code,version,state)).catch(()=>{
      const attempt={version,time:new Date().toISOString(),state:'failed',error:'无法保存采集状态，请检查磁盘空间和写入权限'};
      failures.set(code,attempt);
      return {attempt};
    }).finally(()=>{active=null;});
    return {status:202,version,done};
  }
  async function handle(req,res,path){
    if(!path.startsWith('/financial-api/'))return false;
    const reply=(status,data)=>{sendJson(res,data,status);return true;};
    const post=path==='/financial-api/refresh'&&req.method==='POST';
    if(req.method==='GET'&&path==='/financial-api/fundamentals'){
      const {serveFundamentals}=await import('./warehouse-finance.mjs');
      return serveFundamentals({projectRoot,req,reply,supplied,lookup});
    }
    if(!post&&(req.method!=='GET'||!['/financial-api/status','/financial-api/published','/financial-api/audit'].includes(path)))
      return reply(404,{error:'财务操作不存在'});
    try{
      if(post&&req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host)
        return reply(403,{error:'请在平台内操作'});
      const params=new URL(req.url,'http://localhost').searchParams;
      if(post){
        const {code}=await readJsonBody(req)??{};
        const {status,error,version}=await start(code);
        return reply(status,error?{error}:{code,version});
      }
      const code=params.get('code');
      if(typeof code!=='string'||!/^[036]\d{5}$/.test(code))return reply(400,{error:'请输入六位沪深股票代码'});
      const stock=lookup(code);
      if(!stock)return reply(404,{error:'股票库未收录该代码'});
      const dir=warehousePath(projectRoot,'financial',code);
      const state=await readState(dir);
      if(path.endsWith('/status')){
        return reply(200,{...state,code,name:stock.name,attempt:failures.get(code)||state.attempt,running:active?.code===code});
      }
      const audit=path.endsWith('/audit'),meta=audit?state.review:state.published;
      if(!meta)return reply(404,{error:audit?'暂无核验记录':'暂无通过核验的财报'});
      if(meta.code!==code)throw Error();
      if(params.has('version')&&params.get('version')!==meta.version)return reply(409,{error:'版本已更新，请重新查询'});
      const data=await snapshot(dir,meta,audit);
      const key=audit?'audits':'records';
      if(params.has('date')){
        data[key]=data[key].filter(r=>r.date===params.get('date'));
        if(!data[key].length)return reply(404,{error:'该报告期不可用'});
      }
      if(!audit)supplied('财务数据','新浪三大财报与东财财务指标',meta.version);
      return reply(200,data);
    }catch{return reply(500,{error:'财务数据读取失败或快照损坏，请重新采集'});}
  }
  return {handle,start};
}
