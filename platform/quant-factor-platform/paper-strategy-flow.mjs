import {paperDay, paperHash} from './paper-execution.mjs';
import {snapshotPhase} from './paper-snapshot.mjs';
import {createQuoteRecovery,quoteNames} from './paper-quote-health.mjs';

const kline = 'paper_kline_adjusted_screen_v1';
const spec = {id:kline,name:'K线辅助确认 · 动态筛选',version:'kline-market-adjusted.v1',source:'market-screen',
  factors:['沪深300历史成分','加权K线 ≥ 0.62','趋势背景 ≥ 0.45','派发风险 ≤ 0.62']};
const demo = {id:'offline_equal_weight',name:'离线演练 · 等权轮换',version:'demo.v1',source:'demo',
  status:'ready',canCreate:true,signalDate:null,reason:'5 只 SIM 虚拟股票，切换演练日可观察调仓。',factors:['合成行情','等权排序','隔日轮换']};
const admitted = x => ['ready_local_paper_watch','ready_controlled_paper_watch'].includes(x);
const ready = reason => ({status:'ready',canCreate:true,reason});
const blocked = reason => ({status:'blocked',canCreate:false,reason});
const waiting = reason => ({status:'waiting',canCreate:true,reason});
const sessionData=(coverage,day)=>coverage.availableDates?.find(entry=>entry.date===day)||
  (!coverage.availableDates&&coverage.latestAvailableDate===day&&day?{date:day}:null);
export function independentWatch(row,today){
  if(row.observation!==null||row.strategy_version!=='m-quant-route-v1'||row.action!=='RECORD_ONLY'||!row.runnable)return null;
  const version=/^csi500_low_crowding_reversal_index_enhancement_(v0|v1|v2|v2_1)$/.exec(row.strategy_id)?.[1];
  if(!version)return null;
  const mode={v0:'原策略信号',v1:'候选名单',v2:'固定名单预览',v2_1:'动态选股信号'}[version];
  const {date,codes}=row.watch_selection||{};
  const valid=['v1','v2'].includes(version)&&typeof date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(date)&&date<=today&&
    Number.isFinite(Date.parse(date))&&new Date(date).toISOString().slice(0,10)===date&&
    Array.isArray(codes)&&codes.length>0&&codes.length<=500&&codes.every(c=>typeof c==='string'&&/^\d{6}(?:\.(?:XSHG|XSHE|SH|SZ))?$/.test(c));
  const list=valid?codes.map(c=>c.slice(0,6)):[];
  if(!list.length||new Set(list).size!==list.length)return {mode,reason:'可独立观察 · 等待带日期的'+mode,selected:[]};
  return {mode,date,reason:mode+' · '+date+' · '+list.length+' 只，仅观察',
    selected:list.map((code,i)=>({code,rank:i+1,reason:mode}))};
}
export function platformAdmission(row,today) {
  const watch=independentWatch(row,today);
  if(watch)return {...blocked(watch.reason),watch,signalDate:null,targets:0,gateStatus:row.gate_status,
    action:'RECORD_ONLY',checks:[watch.reason,'模拟账户需要当日目标组合与可执行权重。']};
  const date=Object.hasOwn(row,'source_signal_date')?row.source_signal_date:row.signal_date;
  const observation=row.observation, issues=[];
  if(!row.runnable)issues.push('平台未能生成标准策略信号。');
  if(observation===null)issues.push('未配置模拟观察通道。');
  else if(observation?.allowed===false)issues.push(...(observation.reasons?.length?observation.reasons:['观察资格尚未通过复核。']));
  if(row.action!=='TARGET_PORTFOLIO'){
    if(observation?.allowed && observation.action==='pause_new_entry')issues.push('最新指令暂停开仓。');
    else if(observation?.allowed && observation.action==='close_only')issues.push('最新指令仅允许平仓。');
    else if(!issues.length)issues.push(row.action==='RECORD_ONLY'?'当前只记录信号，未获模拟交易准入。':'缺少可执行的目标组合信号。');
  }
  if(!admitted(row.gate_status)&&!issues.length)issues.push(row.gate_status==='ready_for_controlled_paper_watch'
    ?'已允许受控观察，准入状态与模拟交易要求不匹配。':'尚未通过模拟交易准入。');
  if(row.portfolio_count>50)issues.push('目标组合超过 50 只上限。');
  if(row.unsupported_assets)issues.push('含模拟交易暂不支持的标的'+(row.unsupported_symbols?.length?'（'+row.unsupported_symbols.join('、')+'）':'')+'。');
  const pending=[];
  if(!date)pending.push('未收到带日期的策略信号。');
  else if(date!==today)pending.push('信号日期与今天不符，需更新当日信号。');
  if(!row.portfolio_count)pending.push('尚无目标组合。');
  const gate=issues.length?blocked(issues[0]):pending.length?waiting(pending[0]):ready('按平台发布的当日组合和权重扫描。');
  return {...gate,signalDate:date||null,checks:[...issues,...pending],gateStatus:row.gate_status,
    action:row.action,targets:row.portfolio_count};
}
export function tradingReason(signal,profile,now) {
  if(!signal || signal.schema_version!=='signal.v1' || signal.strategy_id!==profile.strategyId ||
    signal.strategy_version!==profile.strategyVersion) return '策略身份或版本不匹配，等待有效信号';
  if(signal.action!=='TARGET_PORTFOLIO'||!admitted(signal.gate_status))return '策略仅记录或未获模拟准入';
  if(signal.signal_date!==paperDay(now)||!Number.isFinite(Date.parse(signal.effective_at))||paperDay(signal.effective_at)!==paperDay(now)||
      !(Date.parse(signal.effective_at)<=+now && +now<Date.parse(signal.expires_at)))return '信号日期不符或不在有效期，等待当日信号';
  if(!Array.isArray(signal.portfolio)||!signal.portfolio.length)return '没有有效目标，保留持仓并等待新信号';
  return null;
}

// This adapter consumes only server-owned strategy definitions. A client cannot supply a portfolio.
export function createStrategyFlow({catalogProvider,screen,now,signalProvider,calendar,research}) {
  function catalog({refresh=false}={}){
    const strategies=[{...demo}];
    let error=null;
    try {
      const today=paperDay(now()), rows=catalogProvider?.({refresh})?.strategies||[];
      if(screen&&!research) {
        const {coverage}=screen.status();
        let dates=[];
        try {dates=calendar();}catch { /* Keep the strategy list readable when the calendar is offline. */ }
        const last=coverage.latestAvailableDate,i=dates.indexOf(today);
        const eligible=i>0&&!!sessionData(coverage,dates[i-1]);
        const original=rows.find(r=>r.strategy_id==='kline_assisted_confirmation');
        const source=original&&platformAdmission(original,today);
        const status=!coverage.admissionAllowed?blocked('原 K 线策略'+(source?.status==='blocked'?source.reason:'未获模拟准入。')):
          !dates.length?blocked('交易日历不可用。'):
          !eligible?waiting('等待上一交易日完整复权数据。'):ready('启动后按已完成的日K自动筛选。');
        const checks=[status.reason];
        if(!eligible&&i>0)checks.push('需要 '+dates[i-1]+' 的沪深300成分、日K和复权数据。');
        if(!dates.length&&coverage.admissionAllowed===false)checks.push('交易日历不可用。');
        if(eligible)checks.push('本交易日使用 '+dates[i-1]+' 的收盘数据。');
        if(coverage.error)checks.push('同步检查异常，'+coverage.error);
        checks.push('最新可用截面 '+(last||'暂无')+'。');
        const synced=!!last&&coverage.publishedThrough===last&&sessionData(coverage,last)?.source==='paper-daily';
        const dataNote=synced?'模拟盘日 K、成分与复权已同步至 '+last:
          coverage.publishedThrough?'模拟盘日 K '+coverage.publishedThrough+' · 策略数据 '+(last||'待补齐'):'';
        strategies.push({...spec,...status,checks,dataNote,synced,signalDate:eligible&&coverage.admissionAllowed?today:null});
      }
      for(const row of rows){
        if(!row.strategy_id||strategies.some(s=>s.id===row.strategy_id))continue;
        strategies.push({id:row.strategy_id,name:row.strategy_name||row.strategy_id,source:'platform',
          version:row.strategy_version,factorIds:row.factor_ids||[],
          factors:row.factor_names?.length?row.factor_names:['平台目标组合','信号排名','目标权重'],...platformAdmission(row,today)});
      }
      if(research)research.decorate(strategies,rows);
    }catch(e){error=e.message;}
    return {strategies:strategies.sort((a,b)=>Number(b.canCreate)-Number(a.canCreate)),error,brokerExecutionAllowed:false};
  }
  function resolve(profile,{launch=false}={}) {
    if(profile.sourceKind==='platform')return {signal:signalProvider(profile)};
    if(research?.handles(profile.strategyId))return research.resolve(profile,{launch});
    if(profile.strategyId!==kline||!screen)throw Error('无对应的因子筛选器');
    const dates=calendar(), index=dates.indexOf(paperDay(now()));
    const state=screen.status(), coverage=state.coverage;
    if(!coverage.admissionAllowed)return {reason:'原策略目前仅记录，未通过模拟交易准入。'};
    const day=dates[index-1],entry=sessionData(coverage,day);
    if(!day || !entry)
      return {reason:'等待上一交易日的完整成分、日K与复权数据，最新可用截面 '+(coverage.latestAvailableDate||'暂无')+'。'};
    const revision=entry.referenceId?'-'+paperHash([entry.referenceId,coverage.publicationHash]).slice(0,20):'';
    const query={strategy_id:'kline_assisted_confirmation',price_basis:'original_adjusted',top_n:30,as_of:day,request_id:'daily-'+day+revision};
    const result=state.result;
    if(state.running)return {reason:'正在计算复权K线因子，已处理 '+state.processed+' 只。'};
    if(result?.query?.request_id!==query.request_id) {
      if(state.state==='failed'&&state.query?.request_id===query.request_id)
        throw Error('因子筛选失败，未替换股票池。'+(state.error||'请核对数据。'));
      if(launch)screen.start(query);
      return {reason:'等待当日因子筛选完成。'};
    }
    if(result.blocker || result.nextSession!==paperDay(now())) return {reason:result.blocker||'筛选结果的目标交易日不匹配。'};
    return {signal:screen.signal(kline,result.id),selection:result.selected};
  }
  return {catalog,resolve};
}
export function strategyPool(signal,selection=[],quotes=[]) {
  return signal.portfolio.map((p,i)=>{
    const row=selection.find(r=>r.code===p.symbol),v=row?.values;
    const strategyId=signal.strategy_id,strategyVersion=signal.strategy_version;
    let checks;
    if(strategyId==='paper_kline_adjusted_screen_v1'&&strategyVersion==='kline-market-adjusted.v1'&&v){
      checks=[['加权 K 线分数','weighted_kline_score','≥',.62],['趋势分数','trend_context','≥',.45],
        ['派发风险','distribution_risk','≤',.62]].map(([label,key,operator,threshold])=>({label:label+' '+operator+' '+threshold,
          value:Number.isFinite(v[key])?v[key]:null,status:!Number.isFinite(v[key])?'missing':
            (operator==='≥'?v[key]>=threshold:v[key]<=threshold)?'passed':'failed'}));
    }else if(strategyId==='paper_macd_csi300_v1'&&strategyVersion==='macd-local-paper.v1'&&row?.macd){
      const m=row.macd;
      checks=[['前一日 DIF−DEA ≤ 0','previous',v=>v<=0],['当日 DIF > DEA','dif',v=>v>m.dea],
        ['DIF 位于零轴上方','dif',v=>v>0],['当日涨幅 ≥ 1%','change',v=>v>=1]].map(([label,key,predicate])=>({label,value:Number.isFinite(m[key])?m[key]:null,
          status:!Number.isFinite(m[key])?'missing':predicate(m[key])?'passed':'failed'}));
    }
    const hasKline=[v?.weighted_kline_score,v?.trend_context,v?.distribution_risk].every(Number.isFinite);
    const details=hasKline?['加权K线 '+v.weighted_kline_score.toFixed(3),'趋势 '+v.trend_context.toFixed(3),
      '派发风险 '+v.distribution_risk.toFixed(3)].join(' · '):null;
    return {code:p.symbol,name:row?.name||quotes.find(q=>q.code===p.symbol)?.name||p.symbol,
      rank:p.rank??i+1,weight:Number(p.target_weight),reason:details||row?.reason||'策略目标排名 '+(p.rank??i+1),
      ...(row?.score!=null?{score:row.score}:{}),...(v?{values:v}:{}),...(row?.macd?{macd:row.macd}:{}),
      ...(checks?{checks}:{})};
  });
}

export function accountSummary(a) {
  if(!a.available)return null;
  let peak=a.initialCash,drawdownPct=0,closed=0,wins=0;
  const curve=[];
  for(const point of [...a.equityHistory,{time:a.clock,total:a.total}]) {
    peak=Math.max(peak,point.total);
    drawdownPct=Math.max(drawdownPct,100*(peak-point.total)/peak);
    if(curve.at(-1)?.time===point.time)curve.pop();
    curve.push({time:point.time,total:point.total});
  }
  const openPositions=new Map();
  for(const t of a.trades) {
    const p=openPositions.get(t.code)||{qty:0,cash:0};
    const sign=t.side==='buy'?1:-1;
    p.qty+=t.qty*sign;
    p.cash-=Math.round(t.amount*100)*sign+Math.round(t.fees.total*100);
    if(!p.qty){closed++;if(p.cash>0)wins++;openPositions.delete(t.code);}
    else openPositions.set(t.code,p);
  }
  return {returnPct:100*(a.total/a.initialCash-1),drawdownPct,winRate:closed?100*wins/closed:null,
    cashPct:a.total?100*a.cash/a.total:0,closed,curve:curve.filter((p,i)=>i%Math.ceil(curve.length/360)===0||i===curve.length-1)};
}

// A separate quote cadence keeps successive volume samples within the L1 model window.
// Existing global collection targets and other account subscriptions are never reconfigured.
export function createQuotePump({marketCenter,fetchQuotes,calendar,now,supplied,quoteMode='dual'}) {
  let pending=false,lastRequest=-Infinity,closed=false;
  const single=quoteMode==='tencent-only';
  const recovery=createQuoteRecovery(single?['tencent']:undefined);
  async function pulse(lanes){
    if(!fetchQuotes||pending||closed||+now()-lastRequest<3000)return;
    const requested=lanes.map(l=>[l,l.subscription()]).filter(([,s])=>s?.codes.length);
    const codes=[...new Set(requested.flatMap(([,s])=>s.codes))];
    if(!codes.length)return;
    pending=true;
    try {
      if(snapshotPhase(now(),calendar())!=='continuous')return;
      const active=recovery.active(+now());
      if(!active.length)return;
      lastRequest=+now();
      let response;
      try{
        response=await fetchQuotes(codes,active.length===1?{onlyProvider:active[0]}:{});
      }catch(error){
        // Per-provider failures normally arrive as data. A transport timeout of
        // the whole request also means no fresh batch, not a lost account.
        if(single||!/(timeout|timed out|超时|超过.*秒|ECONN|ETIMEDOUT|ENETUNREACH|EAI_AGAIN)/i.test(error.message))throw error;
        response={schema:'paper.quote-batch.v1',codes,receivedAt:now().toISOString(),
          providers:active.map(provider=>({provider,data:[],error:'Timeout'}))};
      }
      const batch=response.managedRecovery?response:recovery.record(response,active,+now());
      if(!response.managedRecovery&&!single){
        const backup=response.providers.find(p=>p.provider==='eastmoney');
        if(backup)batch.providers.push(backup);
      }
      if(closed||snapshotPhase(now(),calendar())!=='continuous')return;
      const live=requested.filter(([lane,s])=>lane.subscription()?.token===s.token);
      if(!live.length)return;
      if(single&&!batch.providers.some(p=>p.provider==='tencent'&&p.data?.length))
        throw Error('腾讯单源不可用，已停机并撤销余单');
      const summary=marketCenter.ingest(batch);
      const cache=marketCenter.cachedBatch(codes,{currentOnly:true});
      const providers=cache.providers.filter(p=>(!single||p.provider==='tencent')&&
        batch.providers.some(feed=>feed.provider===p.provider)).map(provider=>{
        const received=batch.providers.find(p=>p.provider===provider.provider);
        const rejected=(summary.rejected||[]).filter(r=>r.provider===provider.provider);
        const data=provider.data.filter(q=>received?.data?.some(t=>t.code===q.code && t.source_time===q.source_time)
          && !rejected.some(r=>r.code===q.code));
        return {provider:provider.provider,data,rejected,receivedAt:received?.receivedAt,
          issue:received?.error||null,retryAt:received?.retryAt||null};
      });
      for(const p of providers)if(p.data.length)
        supplied?.('模拟盘自动报价','行情中心 · '+quoteNames[p.provider],p.receivedAt||batch.receivedAt);
      for(const [lane,s] of live)lane.receive(s.token,{...cache,receivedAt:batch.receivedAt,providers});
    }catch(e){
      for(const [lane,s] of requested)lane.receive(s.token,null,e);
    }finally{pending=false;}
  }
  return {pulse,dispose(){closed=true;}};
}
export const subscriptionKey=(s,codes)=>paperHash([s.accountId,s.startedAt,s.signalId,codes]);
