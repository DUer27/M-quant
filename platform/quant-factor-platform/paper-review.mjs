import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {paperDeskRoot} from './paper-desk.mjs';
import {paperDay, paperHash} from './paper-execution.mjs';
import {replayFee} from './paper-replay.mjs';
import {readPaperSignalDays} from './paper-signal-days.mjs';
import {SNAPSHOT_POLICY} from './paper-snapshot.mjs';

const codePattern=/^(?:\d{6}|SIM\d{3})$/;
const accountPattern=/^[0-9a-f-]{36}$/;
const dayPattern=/^\d{4}-\d{2}-\d{2}$/;
const validDate=value=>typeof value==='string'&&dayPattern.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
const validNumber=value=>typeof value==='number'&&Number.isFinite(value);
const cents=value=>Math.round(value*100);
const price=value=>validNumber(value)?value.toFixed(2):null;
const money=value=>validNumber(value)?value.toFixed(2)+' 元':null;
const qty=value=>validNumber(value)?value+' 股':null;
const pct=value=>validNumber(value)?(value*100).toFixed(2)+'%':null;
const dateOf=time=>Number.isFinite(Date.parse(time))?paperDay(time):null;
const item=(label,value,status)=>({label,value:value??'未留存',status:status??(value==null?'missing':undefined)});
const section=(note,items,records=[])=>({note,items,records});
const error=(message,status=400)=>Object.assign(Error(message),{status});
const actionLabels={buy:'买入',sell:'卖出'};
const sourceName=source=>{
  if(typeof source!=='string'||!source)return null;
  if(source==='mquant.unified.daily.raw')return '项目合并不复权日K';
  for(const [key,label] of Object.entries({sina:'新浪',tencent:'腾讯',tdx:'通达信',eastmoney:'东方财富'})){
    if(source===key||source.startsWith(key+'.')||source==='external.public-snapshot.'+key+'.v1')return label;
  }
  return source==='virtual.generator.v1'?'虚拟演练':source;
};

// A fallback keeps the original account binding. Prefer the actual sources
// recorded on this quote or fill and never infer a second source from the mode.
function quoteSources(row,binding){
  const primary=sourceName(row?.quoteSource||row?.source||binding);
  const peer=sourceName(row?.crossCheckProvider);
  if(row?.quoteMode==='tencent-only')return '腾讯单源';
  return primary&&peer&&primary!==peer?primary+'＋'+peer:primary;
}

const compareTrades=(a,b)=>a.date.localeCompare(b.date)||Date.parse(a.sourceTime)-Date.parse(b.sourceTime)||
  (a.sequence||0)-(b.sequence||0);

function tradeCases(account,names){
  const byCode=new Map(),cases=[];
  const trades=[...account.trades].sort(compareTrades);
  for(const trade of trades){
    const {code,side,date,id}=trade;
    let position=byCode.get(code);
    if(!position){
      if(side!=='buy')continue;
      position={id,code,name:names.get(code)||code,openedOn:date,closedOn:null,status:'open',
        buyQty:0,sellQty:0,buyCents:0,sellCents:0,buyFeesCents:0,sellFeesCents:0,remainingBasis:0,fills:[]};
      byCode.set(code,position);
      cases.push(position);
    }
    position.fills.push(trade);
    if(side==='buy'){
      position.buyQty+=trade.qty;position.buyCents+=cents(trade.amount);position.buyFeesCents+=cents(trade.fees.total);
      position.remainingBasis+=cents(trade.amount)+cents(trade.fees.total);
    }else{
      // Match the ledger's moving cost basis, including rounding at each partial exit.
      const before=position.buyQty-position.sellQty;
      position.remainingBasis=Math.round(position.remainingBasis*(before-trade.qty)/before);
      position.sellQty+=trade.qty;position.sellCents+=cents(trade.amount);position.sellFeesCents+=cents(trade.fees.total);
      if(position.buyQty===position.sellQty){
        position.status='closed';position.closedOn=date;byCode.delete(code);
      }
    }
  }
  return cases.reverse();
}
function caseView(position,account,orders,findDecision){
  const {id,code,name,status,openedOn,closedOn,buyQty,sellQty,buyCents,sellCents,buyFeesCents,sellFeesCents,fills}=position;
  const cost=buyCents+buyFeesCents,net=sellCents-sellFeesCents-cost;
  const remainingQty=buyQty-sellQty,mark=status==='open'?account.quotes.find(row=>row.code===code&&validNumber(row.last)):null;
  const markCents=status==='closed'||!mark?null:cents(mark.last)*remainingQty;
  const remainingBasis=position.remainingBasis;
  const unrealizedCents=markCents==null?null:markCents-remainingBasis;
  const riskOrders=new Map();
  for(const fill of fills){
    if(fill.side!=='buy')continue;
    const order=orders.get(fill.orderId),detail=findDecision(order),budget=detail?.row.sizing?.budget;
    const prior=riskOrders.get(fill.orderId)||{spent:0,limit:validNumber(budget)&&budget>=0?cents(budget):null};
    prior.spent+=cents(fill.amount)+cents(fill.fees.total);riskOrders.set(fill.orderId,prior);
  }
  const riskCheckAvailable=riskOrders.size>0&&[...riskOrders.values()].every(row=>row.limit!=null);
  const riskExceeded=[...riskOrders.values()].some(row=>row.limit!=null&&row.spent>row.limit);
  const realizedCents=sellCents-sellFeesCents-(cost-remainingBasis);
  const totalCents=status==='closed'?net:unrealizedCents==null?null:realizedCents+unrealizedCents;
  return {id,code,name,status,openedOn,closedOn,buyQty,sellQty,remainingQty,
    netPnl:status==='closed'?net/100:null,returnPct:status==='closed'&&cost?net/cost*100:null,
    remainingCost:remainingBasis/100,marketValue:markCents==null?null:markCents/100,markPrice:mark?.last??null,markTime:mark?.sourceTime??null,
    markSource:quoteSources(mark,account.sourceBinding),unrealizedPnl:unrealizedCents==null?null:unrealizedCents/100,
    realizedPnl:status==='closed'?net/100:realizedCents/100,totalPnl:totalCents==null?null:totalCents/100,
    markReturnPct:totalCents!=null&&cost?totalCents/cost*100:null,riskExceeded,riskCheckAvailable,
    source:[...new Set(fills.map(row=>quoteSources(row)).filter(Boolean))].join(' / ')};
}

// The same symbol can appear in a previous close's pool and a new intraday signal.
// Keep each signal separate and join it to the ledger by intent, never by symbol alone.
function scanHistory(projectRoot,mode,accountId){
  return readPaperSignalDays(projectRoot,mode,accountId).flatMap(day=>{
    if(!Array.isArray(day.signals)||!day.signals.length)return [day];
    return day.signals.filter(signal=>Array.isArray(signal?.rows)).map(signal=>({...signal,day:day.day}));
  }).map(day=>({...day,rows:day.rows.filter(row=>codePattern.test(row?.code||'')).map(row=>({...row,
    at:row.at||day.at,signalId:row.signalId||day.signalId,signalDay:row.signalDay||day.signalDay,
    sourceDay:row.sourceDay||day.sourceDay,day:day.day}))}));
}

// Older automated screens kept the selection metrics in the checksummed screen result.
function screenSelection(projectRoot,source,code){
  const {screen_id:id,screen_checksum:expected}=source?.metadata||{};
  if(!accountPattern.test(id||'')||!expected)return null;
  for(const dir of ['paper-auto-screen','paper-market-screen']){
    try{
      const {checksum,...saved}=JSON.parse(readFileSync(join(projectRoot,'outputs/live-market-data',dir,id+'.json'),'utf8'));
      if(saved.schema!=='paper.market-screen.v1'||saved.id!==id||checksum!==expected||paperHash(saved)!==checksum||
        saved.strategyId!==source.strategy_id||saved.strategyVersion!==source.strategy_version||
        saved.dataDate!==source.metadata.selection_date||saved.nextSession!==source.signal_date)continue;
      const selection=saved.selected.find(row=>row.code===code);
      if(!selection)continue;
      const checks=[];
      for(const [name,limit] of Object.entries(saved.formula?.thresholds||{})){
        const match=/^(.+)_(min|max)$/.exec(name);
        if(!match||!validNumber(limit))continue;
        const [,key,side]=match,value=selection.values?.[key],min=side==='min';
        const label={weighted_kline_score:'加权 K 线分数',trend_context:'趋势分数',distribution_risk:'派发风险'}[key]||key;
        checks.push({label:label+(min?' ≥ ':' ≤ ')+limit,value:validNumber(value)?value:null,
          status:!validNumber(value)?'missing':(min?value>=limit:value<=limit)?'passed':'failed'});
      }
      return {...selection,weight:selection.target_weight,checks};
    }catch{/* The fill is still available if the screen archive is missing. */}
  }
  return null;
}

function decisionFor(projectRoot,mode,accountId,scanDays){
  const cache=new Map(),resolved=new Map(),byIntent=new Map(),selections=new Map();
  for(const day of scanDays)for(const row of day.rows){
    if(row.decision?.id)byIntent.set(row.decision.id,row);
    if(row.selection&&row.signalId)selections.set(row.signalId+'|'+row.code,row);
  }
  return order=>{
    if(!order?.intentId)return null;
    if(resolved.has(order.id))return resolved.get(order.id);
    const key=order.signalId;
    if(/^ab-[a-f0-9]{48}$/.test(key||'')&&!cache.has(key)){
      let evidence=null;
      try{
        const saved=JSON.parse(readFileSync(join(paperDeskRoot(projectRoot,mode),'decisions',key+'.json'),'utf8'));
        if(saved.schema==='paper.automation-decision.v1'&&saved.mode===mode&&saved.accountId===accountId&&Array.isArray(saved.rows)&&saved.source){
          const {generated_at,...stable}=saved.source;
          if(saved.identity===paperHash(stable)&&saved.sourceHash===paperHash(saved.source))evidence=saved;
        }
      }catch{/* Legacy or unavailable audit input. The ledger remains usable. */}
      cache.set(key,evidence);
    }
    const matches=row=>row?.id===order.intentId&&row.code===order.code&&row.side===order.side&&row.qty===order.qty;
    const saved=cache.get(key),plan=saved?.rows.find(matches),evidence=plan?saved:null;
    const scan=byIntent.get(order.intentId),signal=evidence?.source;
    const recorded=matches(scan?.decision)&&(!signal||signal.signal_id===scan.signalId)?scan:null;
    const row=plan||recorded?.decision;
    if(!row)return null;
    const signalId=signal?.signal_id||recorded?.signalId;
    // Legacy scans default signalDay to the storage date, which may be the previous close.
    const explicitDay=recorded?.sourceDay||recorded?.signalDay!==recorded?.day?recorded?.signalDay:null;
    const signalDay=signal?.signal_date||explicitDay||order.day||recorded?.signalDay;
    const pool=signalId?selections.get(signalId+'|'+order.code):null;
    const dataDate=[signal?.metadata?.selection_date,signal?.provenance?.source_date,signal?.provenance?.as_of,
      recorded?.sourceDay,pool?.sourceDay,pool?.day<signalDay?pool.day:null].find(validDate)||null;
    const selection=evidence?.selection?.find?.(item=>item?.code===order.code)||
      (pool&&(!dataDate||dataDate===pool.day)?pool.selection:null);
    const detail={evidence,row,signalId,signalDay,dataDate,selection};
    resolved.set(order.id,detail);
    return detail;
  };
}

function readMarket(dailyProvider,code,account){
  if(account.source==='virtual')return {bars:[],note:'虚拟演练仅显示账本和扫描保留的价格记录，缺失的日线字段留空。'};
  const unavailable={bars:[],note:'该标的暂无可用的本地不复权日K，仍可核对已留存的信号和成交。'};
  try{
    const data=dailyProvider?.(code);
    if(!data?.day?.length||data.code&&data.code!==code||data.provenance?.adjust&&data.provenance.adjust!=='none')return unavailable;
    const bars=data.day.filter(row=>validDate(row.d)&&row.d<=account.day).sort((a,b)=>a.d.localeCompare(b.d));
    if(!bars.length||bars.some((row,i)=>i&&bars[i-1].d===row.d))return unavailable;
    // Calculate over all available bars before applying a user's display range.
    const average=(i,length)=>{
      if(i+1<length)return null;
      let sum=0;
      for(let k=i-length+1;k<=i;k++){
        if(!validNumber(bars[k].c)||bars[k].c<=0)return null;
        sum+=bars[k].c;
      }
      return sum/length;
    };
    return {bars:bars.map((bar,i)=>({...bar,ma20:average(i,20),ma60:average(i,60)})),source:data.provenance?.daily,
      provenance:data.provenance,note:'日行情取自项目本地不复权日K，成交量原始单位为手。扫描行情按报价时间单列。均线使用所选日期之前的历史收盘价预热。'};
  }catch{return unavailable;}
}

function dailyView({code,name,account,scanDays,market,positions,findDecision,orders,selectedCase,start,end}){
  const rows=new Map(),caseIdsByFill=new Map(),caseIdsByOrder=new Map();
  for(const p of positions){
    if(p.code!==code)continue;
    for(const t of p.fills){caseIdsByFill.set(t.id,p.id);caseIdsByOrder.set(t.orderId,p.id);}
  }
  const firstScan=scanDays[0]?.day,firstCase=positions.filter(p=>p.code===code).at(-1)?.openedOn;
  const entry=selectedCase?findDecision(orders.get(selectedCase.fills[0].orderId)):null;
  const selectionDay=entry?.dataDate&&entry.dataDate<=selectedCase.openedOn?entry.dataDate:null;
  const from=start??(selectedCase?(selectionDay||selectedCase.openedOn):[firstScan,firstCase,account.day].filter(Boolean).sort()[0]);
  const through=end??(selectedCase?.closedOn||account.day);
  const inRange=date=>validDate(date)&&date>=from&&date<=through;
  const day=date=>{
    if(!rows.has(date))rows.set(date,{date,open:null,high:null,low:null,close:null,volume:null,ma20:null,ma60:null,source:null,signals:[]});
    return rows.get(date);
  };
  const push=(date,signal)=>{if(inRange(date))day(date).signals.push(signal);};
  const historical=market.bars.filter(row=>row.d<=through);
  const barWindow=historical.filter((row,i)=>row.d>=from||(!start&&!selectedCase&&i>=historical.length-60));
  for(const bar of barWindow){
    const row=day(bar.d);
    Object.assign(row,{open:bar.o??null,high:bar.h??null,low:bar.l??null,close:bar.c??null,ma20:bar.ma20,ma60:bar.ma60,
      volume:bar.v??null,source:sourceName(bar.source||market.source)||'本地不复权日K'});
  }
  const rememberQuote=(date,price,time,source)=>{
    if(!inRange(date)||!validNumber(price)||dateOf(time)!==date)return;
    const target=day(date);
    if(!target.quote||Date.parse(time)>Date.parse(target.quote.time))target.quote={price,time,source};
  };
  const selected=(date,selection,signalId,time,caseId)=>{
    if(!inRange(date))return;
    const current=day(date).signals.find(s=>s.kind==='selected'&&s.signalId===signalId);
    if(current){
      if(caseId)current.caseId=caseId;
      if(!current.checks?.length&&selection.checks?.length)current.checks=selection.checks;
      if(!current.values&&selection.values)current.values=selection.values;
      return;
    }
    push(date,{kind:'selected',label:'入选',status:'selected',reason:selection.reason,signalId,
      rank:selection.rank,weight:selection.weight,score:selection.score,values:selection.values,checks:selection.checks,time,caseId});
  };
  const candidate=(date,plan,signalId,time)=>{
    if(!inRange(date)||!actionLabels[plan.side])return;
    if(plan.id&&day(date).signals.some(signal=>signal.intentId===plan.id))return;
    push(date,{kind:plan.side,label:actionLabels[plan.side]+'候选',status:'candidate',signalId,intentId:plan.id,
      side:plan.side,reason:plan.reason,qty:plan.qty,price:plan.price,score:plan.score,cap:plan.cap,
      reserve:plan.side==='buy'?plan.reserve:undefined,time});
  };
  for(const {day:date,rows:scans} of scanDays){
    const row=scans.find(r=>r.code===code);
    if(!row||!inRange(date))continue;
    const time=row.decision?.sourceTime||row.at;
    if(row.quote)rememberQuote(date,row.quote.last,row.quote.sourceTime||row.at,quoteSources(row.quote,account.sourceBinding));
    else if(row.decision)rememberQuote(date,row.decision.price,time,'扫描时行情');
    if(row.selection)selected(date,row.selection,row.signalId,row.at);
    if(row.decision)candidate(date,row.decision,row.signalId,time);
    if(row.skipped)push(date,{kind:'skipped',label:'未触发',status:'skipped',signalId:row.signalId,side:row.skipped.side,
      score:row.skipped.score,reason:row.skipped.reason,time:row.at});
  }
  for(const order of orders.values()){
    if(order.code!==code)continue;
    const caseId=caseIdsByOrder.get(order.id);
    if(selectedCase&&caseId!==selectedCase.id)continue;
    const detail=findDecision(order),plan=detail?.row,signal=detail?.evidence?.source;
    if(signal&&plan){
      const at=plan.sourceTime||order.signalTime;
      candidate(detail.signalDay,plan,detail.signalId,at);
      rememberQuote(detail.signalDay,plan.price,at,'扫描时行情');
    }
    if(plan?.side==='buy'&&detail.dataDate){
      const target=signal?.portfolio?.find(row=>row.symbol===(plan.symbol||code));
      selected(detail.dataDate,{reason:plan.reason,rank:plan.rank,weight:target?Number(target.target_weight):undefined,
        ...detail.selection},detail.signalId,signal?.generated_at||order.signalTime,caseId);
    }
    push(order.day||dateOf(order.submittedAt),{kind:'order',side:order.side,status:order.status,signalId:detail?.signalId,
      label:actionLabels[order.side]+'委托',qty:order.qty,price:order.cap,time:order.submittedAt,
      reason:[plan?.reason,order.status,order.note].filter(Boolean).join(' · '),caseId});
  }
  const relevant=account.trades.filter(t=>t.code===code&&(!selectedCase||caseIdsByFill.get(t.id)===selectedCase.id)).sort(compareTrades);
  for(const t of relevant){
    push(t.date,{kind:t.side,side:t.side,label:actionLabels[t.side]+'成交',status:'filled',
      reason:quoteSources(t),qty:t.qty,price:t.price,time:t.sourceTime,caseId:caseIdsByFill.get(t.id)});
  }
  const current=account.quotes.find(q=>q.code===code&&validNumber(q.last));
  if(current)rememberQuote(dateOf(current.sourceTime),current.last,current.sourceTime,quoteSources(current,account.sourceBinding));
  const sorted=[...rows.values()].sort((a,b)=>a.date.localeCompare(b.date));
  let held=0,index=0;
  for(const row of sorted){
    while(index<relevant.length&&relevant[index].date<=row.date){
      const trade=relevant[index++];held+=trade.side==='buy'?trade.qty:-trade.qty;
    }
    if(held>0)row.signals.push({kind:'held',status:'held',label:'期末持仓',qty:held,reason:'按当日最后一笔已留存账本成交计算'});
    row.signals.sort((a,b)=>(Date.parse(a.time)||Infinity)-(Date.parse(b.time)||Infinity));
  }
  const range={start:sorted[0]?.date??null,end:sorted.at(-1)?.date??null};
  return {code,name,rows:sorted.reverse(),note:market.note,range,volumeUnit:'手（100 股）'};
}

function estimateAtOpen(plan,opening){
  const sizing=plan?.sizing,targetQty=sizing?.targetQuantity??plan?.targetQuantity;
  if(!validNumber(opening)||cents(opening)<=0||!validNumber(sizing?.budget)||sizing.budget<0||
    !Number.isSafeInteger(targetQty)||targetQty<0)return null;
  const budgetCents=cents(sizing.budget),openCents=cents(opening);
  const reserve=quantity=>openCents*quantity+replayFee('buy',openCents*quantity).total;
  // Reprice only the historical reference. Use the same lot size and account limits as the scan.
  const constraints=[sizing.grossRoom,sizing.symbolLimit].filter(validNumber).map(value=>cents(value)/openCents);
  let shares=Math.max(0,Math.floor(Math.min(targetQty,10_000_000,budgetCents/openCents,...constraints)/100)*100);
  while(shares>=100&&reserve(shares)>budgetCents)shares-=100;
  return {shares,costCents:shares?reserve(shares):0};
}

function nextSession(projectRoot,sourceDay,signalDay){
  if(!sourceDay||!validDate(signalDay)||signalDay<=sourceDay)return null;
  try{
    const {dates}=JSON.parse(readFileSync(join(paperDeskRoot(projectRoot),'calendar.json'),'utf8'));
    const i=dates.indexOf(sourceDay);
    if(i>=0&&validDate(dates[i+1])&&dates[i+1]>sourceDay)return dates[i+1];
  }catch{/* Historical decision files also preserve the target session. */}
  return signalDay;
}

function caseDetails(projectRoot,position,account,market,daily,orders,findDecision){
  const result=caseView(position,account,orders,findDecision),first=position.fills[0],order=orders.get(first.orderId),original=findDecision(order);
  const plan=original?.row,signal=original?.evidence?.source,target=signal?.portfolio?.find(row=>row.symbol===(plan?.symbol||position.code));
  const selection=original?.selection,dataDate=original?.dataDate,signalDay=original?.signalDay;
  const rank=target?.rank??plan?.rank??selection?.rank,weight=target?.target_weight??selection?.weight;
  const opening=market.bars.find(row=>row.d===position.openedOn);
  // A missing bar on the intended session must never silently advance to a later trading day.
  const nextDay=nextSession(projectRoot,dataDate,signalDay);
  const nextOpen=market.bars.find(row=>row.d===nextDay)?.o;
  const nextOpenEstimate=estimateAtOpen(plan,nextOpen);
  const savedSizing=plan?.sizing,budgetPct=savedSizing?.budgetPct??original?.evidence?.settings?.budgetPct;
  const basis=signal?.metadata?.price_basis;
  const checks=Array.isArray(selection?.checks)?selection.checks:[];
  const factors={weighted_kline_score:'加权 K 线分数',trend_context:'趋势分数',distribution_risk:'派发风险',
    kline_event_score:'K 线事件分数',emotion_coefficient_240d:'240 日情绪系数'};
  const virtual=account.source==='virtual';
  const entryNote=virtual?'离线演练使用当日虚拟股票池。以下展示演练排名、权重和扫描依据。':
    dataDate?'按首次买入委托关联的筛选记录核对。':'此笔没有可核验的收盘筛选输入，以下展示可关联的委托或扫描记录。';
  const entry=section(entryNote,[
    item('收盘数据日期',dataDate),item('信号交易日',signalDay),
    item('策略及版本',signal?[signal.metadata?.strategy_name||(signal.strategy_id==='offline_equal_weight'?'离线演练 · 等权轮换':signal.strategy_id),
      signal.strategy_version].filter(Boolean).join(' · '):order?.strategyId),
    item('信号编号',original?.signalId),item('当天实际筛选口径',({none:'不复权',original_adjusted:'原策略复权'})[basis]||basis),
    item('策略目标排名',rank!=null?'第 '+rank+' 位':null),item('目标权重',weight==null?null:pct(Number(weight))),
    item('入选或买入理由',selection?.reason||plan?.reason),
    ...(selection?.reason&&plan?.reason&&selection.reason!==plan.reason?[item('买入候选依据',plan.reason)]:[]),
    ...(selection?.score!=null?[item('收盘筛选评分',selection.score)]:[]),
    ...(plan?.score!=null?[item('分钟模型评分',plan.score)]:[]),
    ...checks.filter(check=>typeof check?.label==='string').map(check=>item(check.label,check.value,check.status)),
    ...(!checks.length?[item('逐项选股门槛',null)]:[]),
    ...Object.entries(selection?.values||{}).slice(0,24).map(([key,value])=>item('当时筛选因子 · '+(factors[key]||key),
      value==null?null:typeof value==='object'?JSON.stringify(value):String(value)))]);
  const sizingNote=virtual?'虚拟股票没有真实开盘价，次日开盘测算留空。可核对演练扫描价、预算、委托和成交。':
    '以收盘后下一交易日的开盘价、留存目标股数和含费预算测算，每手 100 股，计入已记录的仓位上限。缺少交易日历时按信号交易日核对，缺少当天开盘价不顺延。';
  const sizing=section(sizingNote,[
    item('信号使用的数据日期',dataDate),item('数据日期之后首个交易日',nextDay),
    item('该日不复权开盘价',price(nextOpen)),item('次日开盘测算数量',qty(nextOpenEstimate?.shares)),
    item('测算含费金额',money(nextOpenEstimate?.costCents==null?null:nextOpenEstimate.costCents/100)),
    item('当次策略目标股数',qty(savedSizing?.targetQuantity??plan?.targetQuantity)),
    item('留存单笔含费预算',money(savedSizing?.budget)),
    item('买入交易日开盘价',price(opening?.o)),item('扫描时行情价',price(plan?.price)),
    item('买入委托保护上限',price(plan?.cap??order?.cap)),item('单笔预算比例',budgetPct==null?null:budgetPct+'%'),
    item('当时权益',money(savedSizing?.equity)),item('本笔可用资金',money(savedSizing?.availableCash)),
    item('测算预留资金（含费）',money(plan?.reserve)),
    item('首笔委托股数',qty(order?.qty)),item('首笔实际成交',qty(first.qty)+' × '+price(first.price)),
    item('首笔委托未成交股数',order==null?null:qty(order.qty-order.filled))]);
  const lastSale=position.fills.findLast(fill=>fill.side==='sell');
  const exit=lastSale&&findDecision(orders.get(lastSale.orderId));
  const holding=section('从首次买入到仓位归零为一个案例。分批买入或退出、成交时刻和退出理由均来自账本及当时计划。',[
    item('开仓日期',position.openedOn),item('平仓日期',position.closedOn??'尚未平仓'),
    item('累计买入',qty(position.buyQty)),item('累计卖出',qty(position.sellQty)),
    item('本案例剩余股数',qty(result.remainingQty)),item('最近的卖出原因',exit?.row.reason),
    item('卖出前可卖股数',qty(exit?.row.sellable)),
  ],position.fills.map(trade=>{
    const decision=findDecision(orders.get(trade.orderId));
    return {...item(actionLabels[trade.side]+'成交',qty(trade.qty)+' × '+price(trade.price),'passed'),
      date:trade.date,time:trade.sourceTime,side:trade.side,price:trade.price,reason:decision?.row.reason,source:quoteSources(trade)};
  }));
  const fees=Object.fromEntries(['commission','transfer','stamp'].map(key=>[key,position.fills.reduce((sum,t)=>sum+cents(t.fees[key]||0),0)]));
  const gross=(position.sellCents-position.buyCents)/100,net=(position.sellCents-position.buyCents-position.sellFeesCents-position.buyFeesCents)/100;
  const pnl=section('从模拟账本按分核算。买卖价使用实际模拟成交价，账本没有另计固定滑点或企业行动。',[
    item('买入成交金额',money(position.buyCents/100)),item('卖出成交金额',money(position.sellCents/100)),
    item(position.status==='closed'?'卖出金额减买入金额':'累计成交金额差',money(gross)),
    item('买入费用',money(position.buyFeesCents/100)),item('卖出费用',money(position.sellFeesCents/100)),
    item('其中佣金',money(fees.commission/100)),item('其中过户费',money(fees.transfer/100)),item('其中卖出印花税',money(fees.stamp/100)),
    item(position.status==='closed'?'净盈亏':'累计净现金流',money(net)),
    ...(position.status==='open'?[
      item('剩余持仓成本（含买入费）',money(result.remainingCost)),item('持仓市值',money(result.marketValue)),
      item('已实现盈亏',money(result.realizedPnl)),item('未实现盈亏',money(result.unrealizedPnl)),
      item('按当前报价合计盈亏',money(result.totalPnl)),item('按当前报价收益率',result.markReturnPct==null?null:result.markReturnPct.toFixed(2)+'%')
    ]:[item('平仓收益率',result.returnPct==null?null:result.returnPct.toFixed(2)+'%')])]);
  const days=market.bars;
  const audited=position.fills.filter(trade=>trade.crossCheckProvider&&trade.quoteMode!=='tencent-only').length;
  const coverage=days.filter(row=>row.d>=(dataDate||position.openedOn)&&row.d<=(position.closedOn||account.day));
  const snapshot=account.executionPolicy===SNAPSHOT_POLICY||position.fills.some(fill=>fill.quoteMode);
  const assumptions=section('此处列出本案例的本地行情覆盖和账本撮合依据。',[
    item('日K数据范围',days.length?days[0].d+' 至 '+days.at(-1).d+' · '+days.length+' 根':null),
    item('案例范围内的日K',coverage.length+' 根'),
    item('当前显示范围内的日K',daily.rows.filter(row=>row.close!=null).length+' 根'),
    item('本地日K来源',market.provenance?.historySources?.map(sourceName).join(' · ')||market.source),
    item('行情价格口径',days.length?'不复权':null),item('账本成交报价来源',result.source),
    item('有交叉报价证据的成交',account.source==='virtual'?'虚拟演练不涉及外部交叉报价':audited+' / '+position.fills.length),
    item('委托撮合',account.source==='virtual'?'虚拟行情的下一新事件、对手价、可用股数':'下一可用报价事件，按对手价和盘口量模拟'),
    item('可成交量假设',account.source==='virtual'?'虚拟事件提供可用成交股数':snapshot?'同日累计成交量增量的 1%，同时受盘口股数约束':'事件记录的可成交股数'),
    item('成交限制','A 股 T+1，买入以 100 股为一手。市价保护委托首次尝试后的余量失效。'),
    item('实际排队、集合竞价与企业行动','该连续模拟模型未还原','warning')],position.fills.map(trade=>({
      ...item(actionLabels[trade.side]+'行情依据',sourceName(trade.quoteSource||trade.source),'passed'),date:trade.date,time:trade.sourceTime,
      side:trade.side,reason:[trade.crossCheckProvider?'交叉核对 '+sourceName(trade.crossCheckProvider):trade.quoteMode==='tencent-only'?'腾讯单源，未做跨源核对':null,
        trade.eventEvidence?.deltaVolume==null?null:'区间新增 '+qty(trade.eventEvidence.deltaVolume),
        trade.eventEvidence?.availableVolume==null?null:'模拟容量 '+qty(trade.eventEvidence.availableVolume)].filter(Boolean).join(' · '),
    })));
  return {...result,entry,sizing,holding,pnl,assumptions,daily};
}

export function buildPaperReview({projectRoot,mode,account,query={},dailyProvider}){
  if(!['strategy','ai'].includes(mode))throw error('请选择策略或 AI 模拟账户');
  const {account_id:accountId,code,case_id:caseId,start,end}=query;
  if(Object.keys(query).some(key=>!['mode','account_id','code','case_id','start','end'].includes(key)))throw error('复盘查询含未知参数');
  if(!accountPattern.test(accountId||''))throw error('模拟账户编号无效');
  if(!account?.available||account.id!==accountId)throw error('当前账户已切换，请刷新后重试',409);
  if(!account.integrity?.ok)throw error('账本核对失败，暂不能查看复盘',409);
  if(code!=null&&!codePattern.test(code)||caseId!=null&&!accountPattern.test(caseId)||
    start!=null&&!validDate(start)||end!=null&&!validDate(end)||start&&end&&start>end)throw error('复盘查询参数无效');
  const scanDays=scanHistory(projectRoot,mode,accountId);
  const names=new Map();
  const rememberName=({code,name})=>{
    if(!names.has(code)||name&&name!==code)names.set(code,name||code);
  };
  for(const row of account.trades)rememberName(row);
  for(const row of account.orders)rememberName(row);
  for(const day of scanDays)for(const row of day.rows)rememberName(row);
  for(const row of account.quotes)rememberName(row);
  const positions=tradeCases(account,names),orders=new Map(account.orders.map(order=>[order.id,order])),findDecision=decisionFor(projectRoot,mode,accountId,scanDays);
  const securities=[...names].sort(([a],[b])=>a.localeCompare(b)).map(([code,name])=>({code,name}));
  const cases=positions.map(position=>caseView(position,account,orders,findDecision));
  const response={accountId,securities,cases,brokerExecutionAllowed:false};
  const selectedCase=caseId!=null?positions.find(p=>p.id===caseId):null;
  if(caseId!=null&&!selectedCase)throw error('该案例不在当前账户复盘记录中',404);
  if(code!=null&&!names.has(code))throw error('该股票没有当前账户行情、信号或账本记录',404);
  const selectedCode=selectedCase?.code??code;
  if(selectedCase&&code!=null&&code!==selectedCase.code)throw error('所选股票与复盘案例不一致');
  if(selectedCode){
    const relevantDays=scanDays.filter(entry=>entry.rows.some(row=>row.code===selectedCode));
    const market=readMarket(dailyProvider,selectedCode,account);
    const entry=selectedCase?findDecision(orders.get(selectedCase.fills[0].orderId)):null;
    if(entry&&!entry.selection?.checks?.length){
      const archived=screenSelection(projectRoot,entry.evidence?.source,selectedCode);
      if(archived)entry.selection={...entry.selection,...archived};
    }
    const daily=dailyView({code:selectedCode,name:names.get(selectedCode),account,scanDays:relevantDays,market,positions,
      findDecision,orders,selectedCase,start,end});
    if(selectedCase)response.detail=caseDetails(projectRoot,selectedCase,account,market,daily,orders,findDecision);
    else response.daily=daily;
  }
  return response;
}
