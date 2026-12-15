import {existsSync,mkdirSync,readFileSync,readdirSync,renameSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {createLcr} from './paper-lcr.mjs';
import {paperDay,paperHash} from './paper-execution.mjs';
import {analyzePaperAccountSetup} from './paper-account-setup.mjs';
import {createScreenCoverage} from './paper-screen-coverage.mjs';
import {KLINE_FORMULA_SHA256} from './backtest/kline-factors.mjs';
import {platformAdmission,independentWatch} from './paper-strategy-flow.mjs';

// Independent local versions. Never relabel a published RECORD_ONLY signal.
const macdHash='55b460b410ba55396e61d42aec22dbbf7c3c56c0e460d266da78e8b034987a33';
const adapters=[
  {id:'paper_kline_csi300_v2',version:'kline-local-paper.v2',name:'K线辅助确认 · 本地模拟',kind:'kline',
    origin:'kline_assisted_confirmation',limit:30,factors:['沪深300','加权K线 ≥ 0.62','趋势 ≥ 0.45','派发风险 ≤ 0.62','前 30 名']},
  {id:'paper_macd_csi300_v1',version:'macd-local-paper.v1',name:'MACD 动量 · 本地模拟',kind:'macd',
    origin:'macd_momentum_imported',limit:50,factors:['沪深300','MACD 12/26/9','DIF 金叉且为正','涨幅 ≥ 1%','前 50 名']}
];
const sha=data=>createHash('sha256').update(data).digest('hex');
const parse=bytes=>JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
const validHash=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
const check=(name,ok,detail)=>({name,ok,detail});
const keyOf=s=>paperHash([s.id,s.version]);
const fail=reason=>{throw Error(reason);};

function calculate(data){
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('./paper-research-worker.mjs',import.meta.url),
      {execArgv:[],workerData:{...data,kind:'paper-research'}});
    const timer=setTimeout(()=>{reject(Error('因子计算超时，请重新检测'));worker.terminate();},90000);
    worker.once('message',msg=>msg.error?reject(Error(msg.error)):resolve(msg.result));
    worker.once('error',reject);
    worker.once('exit',()=>{clearTimeout(timer);reject(Error('因子计算没有返回结果'));});
  });
}

function historicalAudits(projectRoot){
  try{
    const dir=join(projectRoot,'outputs/strategies/joinquant');
    const last=readdirSync(dir).filter(f=>/^paper_watch_readiness_audit_\d{8}\.json$/.test(f)).sort().at(-1);
    if(!last)return [];
    const audit=parse(readFileSync(join(dir,last)));
    return audit.routes.map(row=>({id:row.strategy_id,asOf:audit.generated_at?.slice(0,10),layer:row.allowed_layer,
      lastDate:row.baseline?.last_date,reason:row.decision_reason,failed:row.checks.filter(c=>!c.passed).map(c=>
        ({recent_layer_activity:'近期活跃度',avg_selected_count:'平均入选数'}[c.name]||c.name)+' '+c.detail)}));
  }catch{return [];}
}

function validateSelection(spec,result,context){
  const {day,next,referenceId,publicationHash,libraryHash,calendarHash}=context;
  const p=result.provenance, u=result.universe, block=result[spec.kind];
  if(result.dataDate!==day||result.nextSession!==next||p?.priceSource!=='paper-daily'||
    p.referenceId!==referenceId||p.publicationHash!==publicationHash||p.calendarHash!==calendarHash||
    p.libraryHash!==libraryHash||!validHash(p.inputsHash))fail('数据、复权证据或交易日已变化，请重新检测');
  if(u?.sourceMembers!==300||!Number.isInteger(u.eligible)||u.eligible<80||u.eligible>300)fail('沪深300有效截面不足或成员异常');
  if(spec.kind==='kline'&&result.formula?.formulaSha256!==KLINE_FORMULA_SHA256)fail('K 线公式版本不匹配');
  const {matched,selected,unsupported}=block;
  if(!Number.isInteger(matched)||matched<0||matched>u.eligible||!Array.isArray(selected)||
    !Number.isInteger(unsupported)||unsupported<0||selected.length+unsupported!==Math.min(matched,spec.limit))
    fail('筛选数量与规则不符');
  const top=selected.length+unsupported;
  for(const [index,row] of selected.entries()){
    const v=row.values,m=row.macd;
    const qualified=spec.kind==='kline'?
      [v?.weighted_kline_score,v?.trend_context,v?.distribution_risk].every(Number.isFinite)&&
        v.weighted_kline_score>=.62&&v.trend_context>=.45&&v.distribution_risk<=.62:
      [m?.dif,m?.dea,m?.change,m?.previous].every(Number.isFinite)&&m.previous<=0&&m.dif>m.dea&&m.dif>0&&m.change>=1;
    if(!qualified||!Number.isFinite(row.score)||!Number.isInteger(row.rank)||row.rank<= (selected[index-1]?.rank||0)||
      row.rank>top||row.target_weight!==Math.min(.1,1/top)||typeof row.code!=='string')fail('入选因子、名次或目标权重异常');
  }
  return block;
}

function buildSignal(spec,report){
  const portfolio=report.selected.map(row=>({symbol:row.code,asset_type:'stock',rank:row.rank,
    target_weight:row.target_weight,target_quantity:null}));
  const day=report.next;
  const identity={schema_version:'signal.v1',strategy_id:spec.id,strategy_version:spec.version,signal_date:day,
    effective_at:day+'T09:30:00+08:00',expires_at:day+'T15:00:00+08:00',portfolio,
    action:'TARGET_PORTFOLIO',gate_status:'ready_local_paper_watch',
    provenance:{...report.provenance,source_date:report.day,source:'local-paper',formulaHash:report.formulaHash},
    metadata:{strategy_name:spec.name,selection_date:report.day,price_basis:'original_adjusted',signal_frequency:'1d'}};
  return {...identity,generated_at:report.checkedAt,signal_id:paperHash(identity)};
}

function localReport(spec,context,result,error,now){
  const {day,next,problem}=context;
  const formulaHash=spec.kind==='macd'?macdHash:KLINE_FORMULA_SHA256;
  const verified=spec.kind!=='macd'||context.importHash===macdHash;
  const checks=[check('策略版本',verified,verified?spec.version:'导入的 MACD 源码已变更或缺失，需重新核对规则'),
    check('交易日与数据',!problem,problem||day+' 复权日 K → '+next+' 执行')];
  const report={checkedAt:now.toISOString(),day,next,formulaHash,checks,selected:[],status:'blocked'};
  if(!verified||problem)return {...report,reason:checks.find(c=>!c.ok).detail,status:verified?'waiting':'blocked'};
  try{
    if(error)fail(error);
    const {matched,selected,unsupported,excluded=[]}=validateSelection(spec,result,context);
    const {eligible}=result.universe;
    Object.assign(report,{matched,unsupported,eligible,selected,excluded,provenance:result.provenance});
    checks.push(check('因子与选股',true,eligible+' / 300 只数据合格，'+matched+' 只满足条件'),
      check('模拟撮合范围',!!selected.length,selected.length+' 只可模拟，'+unsupported+' 只暂不支持，权重留为现金'));
    if(!selected.length)return {...report,status:'waiting',reason:matched?'当前入选标的均不支持撮合':'本期无符合条件的股票，等待新信号'};
    const signal=buildSignal(spec,report);
    const preview=analyzePaperAccountSetup({mode:'external',allocation_scale:1},{signal,now});
    checks.push(check('目标组合',true,preview.count+' 只，原始目标权重合计 '+(preview.targetWeight*100).toFixed(2)+'%，按账户预算和持仓上限执行'),
      check('执行限制',true,'仅本地模拟。盘中另验双源报价、资金、仓位和 T+1，AI 账户另验分钟样本。'));
    return {...report,status:'ready',signalId:signal.signal_id,reason:matched+' 只达标，'+selected.length+' 只可模拟'};
  }catch(e){
    checks.push(check('信号复核',false,e.message));
    return {...report,reason:e.message,selected:[]};
  }
}

function sourceReport(row,at,study){
  const a=platformAdmission(row,paperDay(at));
  if(a.watch){
    const {selected,mode,date,reason}=a.watch;
    const report={checkedAt:at.toISOString(),day:paperDay(at),next:null,status:'waiting',reason,
      selected:[],matched:0,signalId:null,checks:[check('独立观察',null,reason),
        check('模拟账户',false,a.checks[1])]};
    if(date)report.study={day:date,next:null,selected,matched:selected.length,action:'RECORD_ONLY',
      signalId:paperHash([row.strategy_id,row.strategy_version,mode,date,selected])};
    return report;
  }
  const note=row.strategy_id==='daban_pytdx_v2_imported'?'缺少盘中封板盘口和退出规则适配。':
    adapters.some(s=>s.origin===row.strategy_id)?'原策略保留平台准入结论，可另选沪深300本地模拟版。':'观察仅记录平台发布的信号与准入状态。';
  const report={checkedAt:at.toISOString(),day:paperDay(at),next:a.signalDate,status:a.status,reason:a.reason,
    matched:a.targets,signalId:row.source_signal_id,selected:row.source_targets||[],checks:[
      check('来源信号',!!row.runnable,(a.action||'无信号')+' · '+(a.signalDate||'缺少来源日期')+' · '+(a.targets||0)+' 只目标'),
      check('平台准入',a.status==='ready',a.checks.join(' ')||a.reason),check('观察范围',null,note)]};
  if(study&&a.action==='RECORD_ONLY'){
    report.checks.push(check('本地研究',study.status==='ready',study.reason+'。研究选股仅记录，不下单。'));
    if(study.status!=='blocked'&&study.eligible){
      const positions=[...study.selected,...study.excluded].sort((x,y)=>x.rank-y.rank);
      const evidence={id:row.strategy_id,version:row.strategy_version,day:study.day,formula:study.formulaHash,
        inputs:study.provenance,action:'RECORD_ONLY',positions};
      report.study={day:study.day,next:study.next,matched:study.matched,selected:positions,
        signalId:paperHash(evidence),action:'RECORD_ONLY'};
    }
  }
  return report;
}

export function createPaperResearch({projectRoot,catalogProvider,now=()=>new Date(),compute=calculate,supplied,lcr=createLcr({projectRoot,now,supplied}),
  storage=join(projectRoot,'outputs/live-market-data/paper-research'),coverage=createScreenCoverage({projectRoot,now})}){
  const root=join(projectRoot,'platform/quant-factor-platform');
  const handles=id=>lcr.handles(id)||adapters.some(s=>s.id===id);
  const path=spec=>join(storage,keyOf(spec)+'.json');
  let pending=null,timer=null;
  const errors=new Map();
  function read(spec){
    const empty={schema:'paper.research.v1',id:spec.id,version:spec.version,watching:false,history:[],report:null};
    if(!existsSync(path(spec)))return empty;
    try{
      const {checksum,...data}=parse(readFileSync(path(spec)));
      if(data.schema!==empty.schema||data.id!==spec.id||data.version!==spec.version||paperHash(data)!==checksum)
        fail('观察记录校验失败');
      return data;
    }catch{return {...empty,corrupt:true};}
  }
  function save(spec,data){
    if(data.corrupt)fail('观察记录损坏，已停止使用，请核查历史记录');
    const file=path(spec),temp=file+'.'+randomUUID()+'.tmp';
    const clean=JSON.parse(JSON.stringify(data));
    try{
      mkdirSync(storage,{recursive:true});
      writeFileSync(temp,JSON.stringify({...clean,checksum:paperHash(clean)}));
      renameSync(temp,file);
      errors.delete(keyOf(spec));
    }catch(e){errors.set(keyOf(spec),'复核结果未能保存');throw e;}
  }
  function context(){
    const at=now();
    let importHash=null;
    try{
      const defs=parse(readFileSync(join(root,'data/imported-strategies.json')));
      importHash=sha(defs.find(x=>x.id===adapters[1].origin).strategyCode.replaceAll('\r\n','\n'));
    }catch{}
    try{
      const bytes=readFileSync(join(projectRoot,'outputs/live-market-data/calendar.json'));
      const {dates}=parse(bytes);
      if(!Array.isArray(dates)||dates.some((d,i)=>!/^\d{4}-\d{2}-\d{2}$/.test(d)||i&&d<=dates[i-1]))fail('交易日历不可用');
      const day=dates.filter(d=>Date.parse(d+'T18:30:00+08:00')<=+at).at(-1);
      const next=dates.find(d=>d>day);
      if(!day||!next||next<paperDay(at))fail('日历中缺少信号日或下一交易日');
      const c=coverage(),entry=c.availableDates?.find(x=>x.date===day&&x.source==='paper-daily');
      const problem=+at>=Date.parse(next+'T15:00:00+08:00')?'当日信号已到期，等待收盘后新数据':
        !validHash(entry?.referenceId)||!validHash(c.publicationHash)||c.publishedThrough!==day?
          '等待 '+day+' 的模拟盘日 K、沪深300成分与复权数据，已同步至 '+(c.latestAvailableDate||'暂无'):null;
      return {day,next,problem,referenceId:entry?.referenceId||null,publicationHash:c.publicationHash||null,
        calendarHash:sha(bytes),libraryHash:sha(readFileSync(join(root,'config/stock-library.json'))),importHash};
    }catch(e){return {problem:'数据核验失败，'+e.message,importHash};}
  }
  const fingerprint=(spec,ctx)=>paperHash({...ctx,importHash:spec.kind==='macd'?ctx.importHash:KLINE_FORMULA_SHA256});
  const evidence=(spec,ctx)=>spec.kind?fingerprint(spec,ctx):
    paperHash([paperDay(now()),spec.row,...(independentWatch(spec.row,paperDay(now()))?['watch.v1']:[]),spec.adapter?fingerprint(spec.adapter,ctx):null]);
  function list(rows){
    return [...adapters,...rows.filter(r=>r.strategy_id&&!handles(r.strategy_id)).map(row=>({
      id:row.strategy_id,version:row.strategy_version,row,adapter:adapters.find(x=>x.origin===row.strategy_id&&row.action==='RECORD_ONLY')}))];
  }
  function state(spec,ctx){
    const data=read(spec),r=data.report;
    const issue=errors.get(keyOf(spec))||(data.corrupt?'观察记录校验失败':null);
    const stale=!r||r.evidence!==evidence(spec,ctx)||!(Date.parse(r.checkedAt)<=+now());
    if(!issue&&!stale)return data;
    const reason=issue||(spec.kind&&ctx.problem)||(pending?'正在复核最新数据':r?'来源已更新，请重新检测':'等待首次准入检测');
    return {...data,report:{status:issue?'blocked':'waiting',reason,checks:[check('最新复核',false,reason)],selected:[]}};
  }
  function decorate(strategies,rows){
    const ctx=context(),audits=historicalAudits(projectRoot);
    for(const spec of list(rows)){
      const {report:r,history,watching}=state(spec,ctx);
      let item=strategies.find(x=>x.id===spec.id);
      if(spec.kind){
        if(item)fail('本地策略编号与平台来源冲突');
        const ready=r.status==='ready';
        item={...spec,source:'market-screen',status:r.status,canCreate:ready,reason:r.reason,
          action:ready?'TARGET_PORTFOLIO':'RECORD_ONLY',targets:r.selected.length,signalDate:ready?r.next:null,
          dataNote:r.eligible?r.day+' · '+r.eligible+'/300 只可计算':'',synced:!!r.eligible};
        strategies.push(item);
      }
      if(!item)continue;
      item.level=item.status==='ready'?'模拟级':'研究级';
      item.research={local:!!spec.kind,watching,report:r,history:history.slice(0,10),
        audits:audits.filter(x=>x.id===(spec.origin||spec.id))};
      if(!spec.kind&&!item.canCreate&&item.reason==='未配置模拟观察通道。')
        item.reason='原平台缺少模拟观察配置，可独立记录来源状态。';
    }
    lcr.decorate(strategies);
  }
  function record(spec,data,report){
    const recorded=report.study||report,day=recorded.day||paperDay(now());
    const keepSignal=(spec.kind||spec.adapter)&&!recorded.signalId&&data.history.some(x=>x.day===day&&x.signalId);
    if(data.watching&&!keepSignal){
      const positions=recorded.selected.map(x=>({code:x.code,rank:x.rank,weight:x.target_weight,score:x.score}));
      const entry={day,at:report.checkedAt,next:recorded.next,signalId:recorded.signalId,matched:recorded.matched,
        evidence:report.evidence,action:spec.row?.action||'RECORD_ONLY',
        reason:report.study&&spec.row?.watch_selection?report.reason:report.study?'本地研究选出 '+positions.length+' 只，仅记录':report.reason,status:report.status,positions};
      data.history=[entry,...data.history.filter(x=>x.day!==day)].slice(0,250);
    }
    data.report=report;
    save(spec,data);
  }
  async function review(body,automatic){
    const rows=catalogProvider({refresh:!automatic}).strategies;
    const specs=list(rows);
    const selected=body.strategy_id?specs.filter(s=>s.id===body.strategy_id&&s.version===body.strategy_version):specs;
    if(!selected.length)fail('策略或版本已变化，请刷新目录');
    if(body.action==='pause'){
      const spec=selected[0];
      save(spec,{...read(spec),watching:false});
      return;
    }
    const ctx=context(),work=[];
    for(const spec of selected){
      const data=read(spec);
      if(data.corrupt){if(body.strategy_id)fail('观察记录校验失败');continue;}
      const hash=evidence(spec,ctx);
      const age=+now()-Date.parse(data.report?.checkedAt);
      const retry=age>900000&&(spec.kind&&data.report.status==='blocked'||spec.adapter&&!data.report.study&&!ctx.problem);
      if(automatic&&age>=0&&data.report.evidence===hash&&!errors.has(keyOf(spec))&&!retry)continue;
      if(body.action==='watch')data.watching=true;
      work.push({spec,data,hash});
    }
    let result,error;
    if(work.some(w=>w.spec.kind||w.spec.adapter)&&!ctx.problem){
      try{result=await compute({projectRoot,day:ctx.day,now:now().toISOString()});}
      catch(e){error=e.message||'因子计算失败';}
    }
    for(const {spec,data,hash} of work){
      const report=spec.kind?localReport(spec,ctx,result,error,now()):
        sourceReport(spec.row,now(),spec.adapter&&localReport(spec.adapter,ctx,result,error,now()));
      record(spec,data,{...report,evidence:hash});
    }
  }
  async function run(body,automatic=false){
    if(pending){
      if(automatic)return pending;
      await pending;
      if(pending)fail('另一次检测正在进行，请稍后操作');
    }
    pending=review(body,automatic);
    try{await pending;}finally{pending=null;}
  }
  async function action(body){
    if(!body||!['check','watch','pause'].includes(body.action)||
      Object.keys(body).some(k=>!['action','strategy_id','strategy_version'].includes(k))||
      ((body.action!=='check'||'strategy_id' in body||'strategy_version' in body)&&
      (![body.strategy_id,body.strategy_version].every(v=>typeof v==='string'&&v.trim()))))
      fail('请指定有效的策略、版本和观察操作');
    if(body.action==='check'&&!body.strategy_id)await Promise.all([run(body),lcr.refresh()]);
    else await run(body);
  }
  const tick=()=>Promise.all([run({action:'check'},true),lcr.refresh()]);
  const background=()=>tick().catch(e=>console.error('Paper research:',e.message));
  function resolve(profile,{launch=false}={}){
    if(lcr.handles(profile.strategyId))return lcr.resolve(profile,{launch});
    const spec=adapters.find(x=>x.id===profile.strategyId);
    if(!spec||spec.version!==profile.strategyVersion||profile.sourceKind!=='market-screen'||profile.action==='RECORD_ONLY')
      return {reason:'本地策略版本、来源或权限不匹配'};
    const ctx=context(),{report}=state(spec,ctx);
    if(report.status!=='ready'||ctx.problem){
      if(launch&&!report.checkedAt&&!pending)background();
      return {reason:ctx.problem||report.reason};
    }
    const signal=buildSignal(spec,report);
    if(signal.signal_id!==report.signalId||signal.signal_date!==paperDay(now())||
      +now()<Date.parse(signal.effective_at)||+now()>=Date.parse(signal.expires_at))
      return {reason:'等待有效交易日与信号时段'};
    return {signal,selection:report.selected};
  }
  return {decorate,action,resolve,handles,tick,schedule(){
    if(timer)return;
    background();
    timer=setInterval(background,60000);timer.unref();
  },dispose(){clearInterval(timer);timer=null;}};
}
