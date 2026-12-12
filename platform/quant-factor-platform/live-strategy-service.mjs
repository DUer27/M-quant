import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createPaperDesk} from './paper-desk.mjs';
import {snapshotPhase,SNAPSHOT_POLICY} from './paper-snapshot.mjs';
import {LIVE_STRATEGIES,LIVE_STRATEGY_VARIANT,calculateLiveFactors,rankLiveCandidates} from './live-strategy-factors.mjs';
import {liveCalendar,chinaDay,prepareLiveHistories,appendLiveQuotes} from './live-strategy-history.mjs';

const fail=message=>{throw Object.assign(Error(message),{status:409,code:'LIVE_STRATEGY_BLOCKED'});};
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const pending=order=>['待成交','部分成交'].includes(order.status);
export function createLiveStrategyService({projectRoot,marketCenter,parseCsv,now=()=>new Date(),factorCalculator=calculateLiveFactors,historyLoader=prepareLiveHistories}={}){
  const directory=join(projectRoot,'outputs/live-market-data/live-strategies');mkdirSync(directory,{recursive:true});
  const stateFile=join(directory,'controller.json'),historyFile=join(directory,'prepared-history.json');
  const atomic=(file,value)=>{const temp=file+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(value,null,2));renameSync(temp,file);};
  let previous=null;try{previous=JSON.parse(readFileSync(stateFile,'utf8'));}catch{}
  let state={schema:'live-strategy.controller.v1',config:previous?.config||null,setupRequest:previous?.setupRequest||null,accountId:previous?.accountId||null,running:false,phase:'paused',evaluations:previous?.evaluations||0,lastEvaluation:previous?.lastEvaluation||null,lastError:null,events:previous?.events||[],notice:'服务启动后自动策略保持暂停；核对实时行情与账户后再开启'},prepared=null,unsubscribe=null,epoch=0;
  const desk=createPaperDesk({projectRoot,now,timers:false,storageDirectory:join(directory,'accounts')});
  const stamp=()=>now().toISOString(),save=()=>atomic(stateFile,state);
  const event=(type,message,extra={})=>{state.events.push({at:stamp(),type,message,...extra});state.events=state.events.slice(-150);};
  const action=(type,extra={})=>{const account=desk.status();return desk.action({account_id:account.id,expected_revision:account.revision,request_id:'live-'+randomUUID(),action:type,...extra});};
  function calendar(){return liveCalendar(projectRoot);}
  function session(){const dates=calendar(),today=chinaDay(stamp());if(dates.at(-1)<today)fail('交易日历尚未覆盖今天，请先更新');const day=dates.find(date=>date>=today);if(!day)fail('没有可确认的当前或下一交易日');return day;}
  function status(){let phase='unknown';try{phase=snapshotPhase(stamp(),calendar());}catch{}const account=desk.status();return {...structuredClone(state),phase:state.running&&account.quotes?.some(q=>q.problem)?'waiting_quotes':state.phase,marketPhase:phase,account,brokerExecutionAllowed:false,variant:LIVE_STRATEGY_VARIANT,strategies:LIVE_STRATEGIES,
    history:prepared?{sessionDate:prepared.sessionDate,asOf:prepared.previousSession,historyHash:prepared.historyHash,sources:prepared.sources}:null,
    model:'实时双源报价＋250根滚动前复权历史预热；盘中未完成日K参与选股，不外推全天成交量。模拟成交为下一新报价的保守估计，不连接券商。'};}
  function guard(body){const current=desk.status();if(!current.available||body.account_id!==current.id||body.expected_revision!==current.revision)fail('实时模拟账户或版本已变化，请刷新后操作');return current;}
  function pause(message='自动策略已暂停；未完成的策略委托已撤销，持仓和统一行情中心保持独立'){
    epoch++;unsubscribe?.();unsubscribe=null;state.running=false;state.phase='paused';const view=desk.status();
    if(view.available){if(view.signalsEnabled)action('signals',{enabled:false});if(desk.status().tradingEnabled)action('pause-trading');}
    state.notice=message;save();return status();
  }
  function setup(body){
    if(state.running)fail('请先暂停当前自动策略再新建账户');
    if(state.setupRequest?.id===body.request_id){if(state.setupRequest.hash!==hash(body))fail('新建请求编号已用于不同配置');return status();}
    const allowed=['strategyId','codes','initialCash','selectionCount','targetExposure','maxSingleWeight','evaluationSeconds','request_id'];
    if(Object.keys(body).some(key=>!allowed.includes(key)))fail('实时模拟配置包含未知字段');
    if(!LIVE_STRATEGIES.some(spec=>spec.id===body.strategyId)||!Array.isArray(body.codes)||body.codes.length<3||body.codes.length>50||new Set(body.codes).size!==body.codes.length||body.codes.some(code=>typeof code!=='string'||!/^(00|30|60)\d{4}$/.test(code)))fail('请选择已接通的盘中策略和3—50只普通股票');
    const config={strategyId:body.strategyId,codes:[...body.codes].sort(),provider:'sina',selectionCount:body.selectionCount??3,targetExposure:body.targetExposure??.3,maxSingleWeight:body.maxSingleWeight??.1,evaluationSeconds:body.evaluationSeconds??60,rebalanceBand:.01,variant:LIVE_STRATEGY_VARIANT};
    if(!Number.isInteger(config.selectionCount)||config.selectionCount<1||config.selectionCount>Math.min(10,config.codes.length)||typeof config.targetExposure!=='number'||config.targetExposure<=0||config.targetExposure>.8||typeof config.maxSingleWeight!=='number'||config.maxSingleWeight<=0||config.maxSingleWeight>.18||!Number.isInteger(config.evaluationSeconds)||config.evaluationSeconds<30||config.evaluationSeconds>600)fail('入选数、仓位或评估间隔超出首版范围；单股最多18%，总仓位最多80%，评估30—600秒');
    if(!/^[A-Za-z0-9._:-]{1,120}$/.test(body.request_id||''))fail('缺少稳定的新建请求编号');
    const candidate=historyLoader({projectRoot,codes:config.codes,sessionDate:session(),parseCsv,calendar:calendar()});
    // 空账户尚无市场事件；从允许的15秒接收窗口起点开始，避免把正常延迟的首批新鲜报价误判为倒退。
    const current=desk.accounts(),account=desk.begin({source:'external',codes:config.codes,initialCash:body.initialCash??1000000,executionPolicy:SNAPSHOT_POLICY,provider:config.provider,virtualTime:new Date(now().getTime()-15000).toISOString(),request_id:body.request_id,expected_id:current.activeId,expected_revision:current.activeRevision});
    prepared=candidate;atomic(historyFile,prepared);state={...state,config,setupRequest:{id:body.request_id,hash:hash(body)},accountId:account.id,running:false,phase:'prepared',evaluations:0,lastEvaluation:null,lastError:null,events:[],notice:'独立实时模拟账户已准备；点击开启后才接收实时行情并自动生成模拟委托'};event('prepared',state.notice);save();return status();
  }
  function prepareForCurrentDay(){if(!state.config)fail('请先准备独立实时模拟账户');const day=session();if(!prepared||prepared.sessionDate!==day){prepared=historyLoader({projectRoot,codes:state.config.codes,sessionDate:day,parseCsv,calendar:calendar()});atomic(historyFile,prepared);}if(prepared.historyHash!==hash({sessionDate:prepared.sessionDate,histories:prepared.histories,sources:prepared.sources})||JSON.stringify(Object.keys(prepared.histories).sort())!==JSON.stringify(state.config.codes))fail('预热历史完整性或股票池不符，请重新准备');return prepared;}
  function submitPlan(plan,input,account){
    const cfg=state.config,selected=new Set(plan.selectedCodes),weight=selected.size?Math.min(cfg.targetExposure/selected.size,cfg.maxSingleWeight):0;
    for(const order of account.orders.filter(pending))if(order.strategyId&&((order.side==='buy'&&!selected.has(order.code))||(order.side==='sell'&&selected.has(order.code))))action('cancel',{order_id:order.id});
    const submitted=[],blocked=[];
    const ordered=[...account.positions.filter(p=>p.qty&&!selected.has(p.code)).map(p=>p.code),...plan.selectedCodes];
    for(const code of [...new Set(ordered)]){
      const current=desk.status(),quote=current.quotes.find(q=>q.code===code),position=current.positions.find(p=>p.code===code);
      if(!quote||quote.problem||current.orders.some(o=>o.code===code&&pending(o)))continue;
      const target=selected.has(code)?Math.floor(current.total*weight/(quote.ask*100))*100:0,delta=target-position.qty;
      if(delta===0||selected.has(code)&&Math.abs(delta*quote.last)<current.total*cfg.rebalanceBand)continue;
      const side=delta>0?'buy':'sell';let qty=side==='sell'?Math.min(-delta,position.sellable):delta;
      qty=Math.floor(qty/100)*100;if(side==='sell'&&target===0&&position.sellable<100)qty=position.sellable;
      if(qty<=0){if(side==='sell')blocked.push({code,reason:'T+1可卖持仓不足'});continue;}
      if(side==='buy'&&!position.qty){const existing=current.positions.filter(p=>p.qty>0).length,newBuys=new Set(current.orders.filter(o=>pending(o)&&o.side==='buy'&&!current.positions.find(p=>p.code===o.code)?.qty).map(o=>o.code));if(existing+newBuys.size>=cfg.selectionCount){blocked.push({code,reason:'旧持仓尚未退出，暂不突破目标持仓数'});continue;}}
      const signalId=hash({account:current.id,inputHash:input.inputHash,code,side,qty}).slice(0,64);
      try{const next=desk.action({account_id:current.id,expected_revision:current.revision,request_id:'rt-'+signalId,action:'signal',strategy_id:cfg.strategyId+'.intraday',signal_id:signalId,source_binding:current.sourceBinding,signal_time:quote.sourceTime,quote_sequence:quote.sequence,code,side,type:'market',qty,tif:'IOC'});submitted.push({code,side,qty,signalId,orderId:next.orders[0].id});}
      catch(error){blocked.push({code,reason:error.message});}
    }
    return {submitted,blocked};
  }
  async function consume(batch,meta={}){
    if(!state.running)return;const token=epoch;
    if(meta.sessionEnded){if(desk.status().available&&meta.calendarKnown)action('market-close');pause(meta.calendarKnown?'交易会话已结束，DAY余单失效，自动策略暂停':'日历未确认，自动策略已暂停，不推断订单到期');return;}
    try{
      if(desk.status().id!==state.accountId)fail('独立实时账户已变化，停止投递');
      prepareForCurrentDay();const cfg=state.config,selected={...batch,codes:cfg.codes,providers:batch.providers.map(p=>({...p,data:(p.data||[]).filter(q=>cfg.codes.includes(q.code))}))};
      const before=desk.status();if(before.day!==chinaDay(stamp())&&before.positions.some(p=>p.qty)){for(const p of before.positions.filter(p=>p.qty)){const previous=before.quotes.find(q=>q.code===p.code),next=selected.providers.find(p=>p.provider===cfg.provider)?.data.find(q=>q.code===p.code);if(!next||Math.abs(previous.last-next.previous_close)>.021)fail('持仓跨日价格基准改变，需核对公司行动后再恢复');}}
      const account=desk.acceptSnapshots({account_id:state.accountId,batch:selected,provider:cfg.provider,calendar:calendar()});
      state.lastQuoteAt=stamp();state.lastQuoteSummary=account.lastSnapshot;
      if(account.halted)fail('模拟账户风控暂停：'+account.haltReason);
      if(snapshotPhase(stamp(),calendar())!=='continuous'||account.lastSnapshot.accepted!==cfg.codes.length||account.quotes.some(q=>q.problem)){state.phase='waiting_quotes';state.lastError='等待当前股票池完整的新鲜双源报价';save();return;}
      if(state.lastEvaluation&&Date.parse(stamp())-Date.parse(state.lastEvaluation.at)<cfg.evaluationSeconds*1000){state.phase='running';state.lastError=null;save();return;}
      const input=appendLiveQuotes(prepared,selected,{codes:cfg.codes,provider:cfg.provider,now:stamp()});
      const factorRows=factorCalculator(input.histories,{strategyId:cfg.strategyId,sessionDate:input.sessionDate,turnover:input.turnover});
      const plan=rankLiveCandidates(factorRows,cfg.strategyId,cfg.selectionCount);
      if(token!==epoch||!state.running)return;
      if(!desk.status().tradingEnabled)action('resume-trading');if(!desk.status().signalsEnabled)action('signals',{enabled:true});
      input.inputHash=hash({historyHash:prepared.historyHash,sourceTimes:input.sourceTimes,rows:factorRows,config:cfg});
      const execution=submitPlan(plan,input,desk.status());
      state.evaluations++;state.phase='running';state.lastError=null;state.lastEvaluation={at:stamp(),sessionDate:input.sessionDate,sourceTimes:input.sourceTimes,inputHash:input.inputHash,historyHash:prepared.historyHash,selectedCodes:plan.selectedCodes,rankedCandidates:plan.rankedCandidates,...execution};
      atomic(join(directory,'latest-evaluation.json'),state.lastEvaluation);event('evaluated','盘中评估完成；委托仅等待之后的新报价撮合',{selected:plan.selectedCodes,submitted:execution.submitted.length,blocked:execution.blocked.length});save();
    }catch(error){state.lastError=error.message;event('blocked',error.message);pause('策略输入或账户检查未通过，已暂停自动策略：'+error.message);state.phase='blocked';state.lastError=error.message;save();}
  }
  function start(body){guard(body);prepareForCurrentDay();if(state.running)fail('实时策略已在运行');if(snapshotPhase(stamp(),calendar())!=='continuous')fail('当前不在真实交易日的连续交易时段；账户已准备，交易时段再开启');
    const current=desk.status();if(current.halted)fail('账户处于风控暂停，需要先核对账本并新建或恢复账户');
    epoch++;unsubscribe=marketCenter.subscribe('live-strategy-engine',consume,{codes:state.config.codes});
    try{marketCenter.start({codes:[...new Set([...marketCenter.status().collection.codes,...state.config.codes])]});}catch(error){unsubscribe();unsubscribe=null;throw error;}
    state.running=true;state.phase='waiting_quotes';state.notice='正在接收统一行情中心实时报价；数据齐全后评估并提交模拟委托';save();return status();
  }
  async function once(body){
    guard(body);if(state.running)fail('自动策略已开启，不必重复获取');prepareForCurrentDay();
    const token=epoch,accountId=state.accountId,codes=[...state.config.codes];
    const result=await marketCenter.once({codes:[...new Set([...marketCenter.status().collection.codes,...codes])]});
    if(token!==epoch||state.running||state.accountId!==accountId)fail('行情检查期间账户状态已变化，请刷新');
    if(result.error)fail('行情检查失败：'+result.error);
    const selected={...result.batch,codes,providers:(result.batch?.providers||[]).map(p=>({...p,data:(p.data||[]).filter(q=>codes.includes(q.code))}))};
    const current=desk.status();if(current.signalsEnabled)action('signals',{enabled:false});if(desk.status().tradingEnabled)action('pause-trading');
    const account=desk.acceptSnapshots({account_id:accountId,batch:selected,provider:state.config.provider,calendar:calendar()});
    state.lastQuoteAt=stamp();state.lastQuoteSummary=account.lastSnapshot;state.lastError=null;
    state.notice=account.lastSnapshot.accepted===codes.length?'行情检查完成；自动策略仍暂停，未生成信号或模拟委托':'本轮没有完整的新鲜双源报价；休市报价不能用于生成盘中信号';
    save();return {state:status(),observationOnly:true,marketResult:{at:stamp(),accepted:account.lastSnapshot.accepted}};
  }
  try{if(existsSync(historyFile))prepared=JSON.parse(readFileSync(historyFile,'utf8'));}catch{state.lastError='原预热文件不可读，请重新准备，已有账户保留';}
  save();return {status,setup,start,pause,once,consume,export:()=>({schema:'live-strategy.report.v1',exportedAt:stamp(),controller:status(),paper:desk.status().available?desk.exportAccount():null}),dispose(){pause('实时策略服务已停止，账户和持仓保留');desk.dispose();}};
}

export function createLiveStrategyApi({service,sendJson,readJsonBody}){
  return async(req,res,pathname)=>{if(!pathname.startsWith('/live-strategy-api/'))return false;
    try{const route=pathname.slice('/live-strategy-api/'.length);
      if(req.method==='GET'&&route==='status'){sendJson(res,service.status());return true;}
      if(req.method==='GET'&&route==='export'){sendJson(res,service.export());return true;}
      if(req.method!=='POST')return false;
      if(req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host){sendJson(res,{error:'只允许从本平台控制实时模拟'},403);return true;}
      const body=await readJsonBody(req);let result;
      if(route==='setup')result=service.setup(body);else if(route==='start')result=service.start(body);else if(route==='pause')result=service.pause();else if(route==='once')result=await service.once(body);else return false;
      sendJson(res,result,route==='setup'?201:200);return true;
    }catch(error){sendJson(res,{error:error.message,code:error.code||'LIVE_STRATEGY_ERROR'},error.status||400);return true;}
  };
}
