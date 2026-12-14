import {existsSync,readFileSync,writeFileSync,mkdirSync,renameSync,readdirSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {Worker} from 'node:worker_threads';
import {randomUUID} from 'node:crypto';
import {paperHash} from './paper-execution.mjs';
import {validateMarketScreenQuery} from './paper-market-screen-worker.mjs';
import {createScreenCoverage} from './paper-screen-coverage.mjs';

const validId=id=>typeof id==='string'&&/^[a-f0-9-]{36}$/.test(id);
const read=path=>JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
function verified(result){const {checksum,...payload}=result||{};if(payload.schema!=='paper.market-screen.v1'||!validId(payload.id)||checksum!==paperHash(payload))throw Error('市场筛选结果SHA或格式异常，拒绝使用');return result;}
export function createPaperMarketScreen({projectRoot,dynamic=false,now=()=>new Date(),admissionProvider=()=>false,workerFactory=(url,options)=>new Worker(url,options)}={}){
  const dir=join(projectRoot,'outputs/live-market-data',dynamic?'paper-auto-screen':'paper-market-screen'),latestFile=join(dir,'latest.json'),usableFile=join(dir,'last-usable.json'),dateCoverage=createScreenCoverage({projectRoot,now});let worker=null,latest=null,lastUsable=null,state={state:'idle',processed:0,total:0};
  const atomic=(file,data)=>{mkdirSync(dir,{recursive:true});const temp=file+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(data));renameSync(temp,file);};
  const admitted=()=>{try{return admissionProvider()===true;}catch{return false;}};
  try{if(existsSync(latestFile)){latest=verified(read(latestFile));state={state:'ready',processed:latest.universe.published,total:latest.universe.published};}}catch(error){state={state:'failed',processed:0,total:0,error:error.message};}
  const analysisOf=result=>result.analysis||{status:result.universe.sourceMembers===0||result.universe.eligible<80?'data_unavailable':result.matched===0?'no_match':result.selected.length?'ready':'unsupported',evaluated:result.universe.sourceMembers>0&&result.universe.eligible>=80};
  const usable=result=>!!result&&!result.blocker&&result.selected?.length>0;
  try{if(usable(latest))lastUsable=latest;else if(existsSync(usableFile))lastUsable=verified(read(usableFile));}catch{}
  if(!usable(lastUsable)&&existsSync(dir))for(const name of readdirSync(dir).filter(name=>/^[a-f0-9-]{36}\.json$/.test(name)).sort((a,b)=>statSync(join(dir,b)).mtimeMs-statSync(join(dir,a)).mtimeMs).slice(0,100))try{const saved=verified(read(join(dir,name)));if(usable(saved)){lastUsable=saved;break;}}catch{}
  const view=result=>{if(!result)return null;const {rejected,...rest}=result,analysis=analysisOf(result),counts={},missingMembership=!result.universe.sourceMembers&&analysis.status==='data_unavailable';if(!missingMembership)for(const row of rejected)counts[row.reason]=(counts[row.reason]||0)+1;return {...rest,analysis,matched:analysis.evaluated?result.matched:null,universe:{...result.universe,...(missingMembership?{sourceMembers:null,dataChecked:0}:{})},rejectionCounts:counts};};
  const coverage=()=>({...dateCoverage(),admissionAllowed:admitted()});
  const status=()=>({...state,running:!!worker,result:view(latest),lastUsableResult:view(lastUsable),coverage:coverage(),brokerExecutionAllowed:false});
  const result=id=>{if(!validId(id))throw Error('筛选结果编号无效');const saved=verified(read(join(dir,id+'.json')));if(saved.id!==id)throw Error('筛选结果身份不符');return saved;};
  function start(body){
    let query=validateMarketScreenQuery(body);
    const previous=worker?state.query:latest?.query;
    if(previous?.request_id===query.request_id&&!query.as_of)query={...query,as_of:previous.as_of};
    if(worker){if(paperHash(state.query)!==paperHash(query))throw Error('已有筛选任务运行，请等待或取消后再选择');return status();}
    if(latest?.query.request_id===query.request_id){if(paperHash(query)!==paperHash(latest.query))throw Error('筛选请求编号已用于不同配置');return status();}
    const dates=coverage();
    if(!query.as_of){if(!dates.latestAvailableDate)throw Error('当前没有通过数据准备检查的日期；请先补齐历史成分、复权和状态证据');query={...query,as_of:dates.latestAvailableDate};}
    if(!dates.availableDates.some(row=>row.date===query.as_of))throw Error(`${query.as_of}缺少足够的原策略成分、复权或状态数据，未进行策略评估。${dates.latestAvailableDate?'最新可用日期为'+dates.latestAvailableDate+'，这是已完成日K的历史截面。':'当前没有可用日期。'}`);
    const id=randomUUID(),startedAt=now().toISOString();state={state:'running',id,query,processed:0,total:0,startedAt};
    let active;try{active=workerFactory(new URL('./paper-market-screen-worker.mjs',import.meta.url),{execArgv:[],workerData:{kind:'paper-market-screen',projectRoot,query,id,now:startedAt}});}catch(error){state={...state,state:'failed',error:error.message};throw error;}worker=active;
    active.on('message',message=>{
      if(worker!==active)return;
      if(message.type==='progress')state={...state,...message.progress};
      if(message.type==='failure')state={...state,state:'failed',error:message.error};
      if(message.type==='result')try{const saved=verified(message.result);if(saved.id!==id||paperHash(saved.query)!==paperHash(query))throw Error('筛选结果与任务身份不符');atomic(join(dir,id+'.json'),saved);atomic(latestFile,saved);latest=saved;if(usable(saved)){atomic(usableFile,saved);lastUsable=saved;}state={...state,state:analysisOf(saved).status==='data_unavailable'?'blocked':'ready',processed:saved.universe.dataChecked??saved.universe.published,total:saved.universe.published,finishedAt:now().toISOString()};}catch(error){state={...state,state:'failed',error:error.message};}
    });
    active.on('error',error=>{if(worker===active)state={...state,state:'failed',error:error.message};});
    active.on('exit',code=>{if(worker!==active)return;worker=null;if(state.state==='running')state={...state,state:'failed',error:'筛选任务未保存结果即退出：'+code};});return status();
  }
  function cancel(){if(worker){const active=worker;worker=null;active.terminate();state={...state,state:'cancelled',error:null,finishedAt:now().toISOString()};}return status();}
  function details(query={}){
    if(Object.keys(query).some(key=>!['result_id','category','offset','limit'].includes(key)))throw Error('筛选明细含未知参数');
    const offset=Number(query.offset??0),limit=Number(query.limit??50),category=query.category||'rejected';
    if(!Number.isInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>100||!['selected','rejected'].includes(category))throw Error('筛选明细分类或分页无效');
    const saved=result(query.result_id),rows=saved[category];return {id:saved.id,total:rows.length,offset,limit,rows:rows.slice(offset,offset+limit)};
  }
  function signal(strategyId,id=latest?.id){
    const saved=result(id);if(strategyId!==saved.strategyId)throw Error('筛选结果与策略身份不匹配');if(saved.blocker)throw Error(saved.blocker);
    const portfolio=saved.selected.map(row=>({symbol:row.code,asset_type:'stock',target_weight:row.target_weight,target_quantity:null,rank:row.rank}));
    const allowed=admitted(),action=allowed?'TARGET_PORTFOLIO':'RECORD_ONLY';
    const identity={strategyId,version:saved.strategyVersion,dataDate:saved.dataDate,nextSession:saved.nextSession,portfolio,provenance:saved.provenance,formula:saved.formula,action};
    return {schema_version:'signal.v1',signal_id:paperHash(identity),strategy_id:strategyId,strategy_version:saved.strategyVersion,generated_at:saved.createdAt,signal_date:saved.nextSession,effective_at:saved.nextSession+'T09:30:00+08:00',expires_at:allowed?saved.nextSession+'T15:00:00+08:00':null,action,gate_status:allowed?'ready_local_paper_watch':'source_strategy_not_admitted',portfolio,provenance:{source:'M-quant market screen',source_date:saved.dataDate,run_id:saved.id,inputs_hash:saved.provenance.inputsHash},metadata:{strategy_name:'K线辅助确认 · 复权市场筛选版',source_strategy_id:'kline_assisted_confirmation',source_strategy_name:'K线辅助确认策略',signal_frequency:'1d',screen_id:saved.id,screen_checksum:saved.checksum,price_basis:saved.priceBasis,selection_date:saved.dataDate,selected_count:portfolio.length,scope:saved.universe.scope,export_warning:saved.note+(allowed?'':' 原策略自动交易准入尚未开放，此信号仅记录。')}};
  }
  function setupSignal(id){const saved=result(id);return signal(saved.strategyId,id);}
  return {status,start,cancel,details,signal,setupSignal,dispose(){cancel();}};
}
