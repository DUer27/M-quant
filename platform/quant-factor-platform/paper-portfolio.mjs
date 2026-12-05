// Historical multi-symbol account. Uses the existing single-symbol order and fill rules.
import {createHash,randomUUID} from 'node:crypto';
import {auditOrderManagement} from './paper-order-management.mjs';
import {historyBinding,validHistoryBinding,historySnapshotHash,historyDisplayFields} from './paper-history-sources.mjs';
export const isPortfolio=s=>s?.schema==='paper-portfolio.v1';
export const portfolioDate=s=>s.dates[s.cursor];
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const portfolioHash=s=>hash(s.source==='tdx.local.daily'?{instruments:s.instruments,dates:s.dates}:{source:s.source,adjust:s.adjust,instruments:s.instruments,dates:s.dates});
export const portfolioInstrument=(s,code)=>s.instruments.find(i=>i.code===code);
export const knownBar=(instrument,date)=>instrument.bars.findLast(b=>b.d<=date);

export function newPortfolio(symbols,{today,startDate,id=randomUUID(),timestamp=new Date().toISOString(),validate,rules}) {
  if(!Array.isArray(symbols)||symbols.length<2||symbols.length>10||new Set(symbols.map(i=>i.code)).size!==symbols.length)throw Error('组合账户需选择2—10只不重复股票');
  if(new Set(symbols.map(s=>s.provenance?.daily)).size!==1||symbols.some(s=>s.provenance?.adjust!=='none'))throw Error('组合必须使用同一来源的不复权日线，不得混用通达信与其他来源');
  const instruments=symbols.map(symbol=>({code:symbol.code,name:symbol.name,bars:validate(symbol,today)})).sort((a,b)=>a.code.localeCompare(b.code));
  const end=instruments.map(i=>i.bars.at(-1).d).sort()[0];
  const dates=[...new Set(instruments.flatMap(i=>i.bars.map(b=>b.d)))].filter(d=>d<=end).sort();
  const earliest=instruments.map(i=>i.bars[20].d).sort().at(-1),minimum=dates.findIndex(d=>d>=earliest);
  const cursor=startDate?dates.indexOf(startDate):Math.max(minimum,dates.length-61);
  if(minimum<0||cursor<minimum||cursor>=dates.length-1)throw Error('组合起始日须让每股具有20根预热历史，且后续有可推进的组合数据日');
  const s={schema:'paper-portfolio.v1',id,revision:1,mode:'historical',source:symbols[0].provenance.daily,adjust:'none',code:instruments[0].code,name:instruments.length+'股组合账户',
    instruments,dates,cursor,dataHash:null,initialCash:100000000,cash:100000000,positions:Object.fromEntries(instruments.map(i=>[i.code,{qty:0,cost:0,lots:[]}])) ,
    orders:[],trades:[],flows:[],rules:{...rules},strategy:{enabled:false,logs:[]},instructions:{enabled:false,receipts:[]},createdAt:timestamp,updatedAt:timestamp,lastAction:'已新建组合历史账户，共用100万元模拟资金',
    alignment:{policy:'observed-union.v1',calendarVerified:false,through:end}};
  s.dataHash=portfolioHash(s);return s;
}
function singleProjection(s,code,{orders=s.orders.filter(o=>o.code===code)}={}) {
  const instrument=portfolioInstrument(s,code);if(!instrument)throw Error('委托股票不在当前组合账户中');
  const date=portfolioDate(s),cursor=instrument.bars.findLastIndex(b=>b.d<=date);
  return {schema:'paper-replay.v1',id:s.id,revision:s.revision,mode:'historical',source:s.source,adjust:s.adjust,code,name:instrument.name,
    bars:instrument.bars,cursor,initialCash:s.initialCash,cash:s.cash,position:s.positions[code],orders,trades:[],flows:[],rules:s.rules};
}
export function portfolioOrder(state,{code,side,price,qty,id},{order}) {
  if(typeof code!=='string'||!portfolioInstrument(state,code))throw Error('请选择组合中的股票后再委托');
  const instrument=portfolioInstrument(state,code),date=portfolioDate(state);
  if(knownBar(instrument,date)?.d!==date)throw Error('该股在当前组合数据日缺少行情，禁止使用旧价提交委托');
  if(state.cursor>=state.dates.length-1)throw Error('回放已到历史末尾');
  if(state.orders.length>=500)throw Error('本账户已达500笔委托上限');
  // All buy reservations compete for one cash balance; sell reservations stay symbol-specific.
  const relevant=state.orders.filter(o=>o.side==='buy'||o.code===code);
  const single=singleProjection(state,code,{orders:relevant});
  const proposed=order(single,{side,price,qty,id});
  const next=structuredClone(state);next.orders.unshift(proposed.orders[0]);next.lastAction=code+'：'+proposed.lastAction;return next;
}
export function stepPortfolio(state,{step}) {
  if(state.cursor>=state.dates.length-1)throw Error('已到组合回放末尾');
  const next=structuredClone(state),date=next.dates[next.cursor+1],used={};let fills=0;
  // Global FIFO, not stock-code order. Existing buy orders already reserve their complete cost.
  for(const pending of [...next.orders].reverse().filter(o=>o.status==='待成交')) {
    const instrument=portfolioInstrument(next,pending.code),bar=instrument?.bars.find(b=>b.d===date);
    const capacity=bar?Math.floor(bar.volumeShares*next.rules.volumeCap/100)*100:0;
    let reason=!bar?'下一组合数据日缺少该股行情，委托失效；未跳过缺口追溯成交':null;
    if(!reason&&(used[pending.code]||0)+pending.qty>capacity)reason='超过该股当日成交量1%的模型容量上限';
    if(reason){pending.status='已失效';pending.reserve=0;pending.note=reason;continue;}
    const single=singleProjection(next,pending.code,{orders:[pending]}),result=step(single);
    Object.assign(pending,result.orders[0]);next.cash=result.cash;next.positions[pending.code]=result.position;
    if(result.trades.length){
      used[pending.code]=(used[pending.code]||0)+pending.qty;fills++;
      next.trades.unshift(result.trades[0]);next.flows.unshift({...result.flows[0],code:pending.code,orderId:pending.id});
    }
  }
  next.cursor++;next.lastAction='组合推进到'+date+'，模型成交'+fills+'笔；各股缺口单独检查';return next;
}

export function portfolioInstructionContext(s,code) {
  const date=portfolioDate(s),instrument=portfolioInstrument(s,code),heldCash=s.orders.filter(o=>o.status==='待成交'&&o.side==='buy').reduce((n,o)=>n+o.reserve,0);
  const heldShares=s.orders.filter(o=>o.status==='待成交'&&o.side==='sell'&&o.code===code).reduce((n,o)=>n+o.qty,0),staleHeldCodes=[];
  let equity=s.cash;
  for(const item of s.instruments){const bar=knownBar(item,date),qty=s.positions[item.code].qty;equity+=qty*bar.c;if(qty&&bar.d!==date)staleHeldCodes.push(item.code);}
  return {isPortfolio:true,date,remaining:s.dates.length-s.cursor-1,symbolExists:!!instrument,bar:instrument?knownBar(instrument,date):null,position:instrument?s.positions[code]:null,
    held:{cash:heldCash,shares:heldShares},equity,staleHeldCodes};
}
export function portfolioView(s,{audit,receipts}) {
  const date=portfolioDate(s),symbols=[],positions={},valuations=[],cashReserved=s.orders.filter(o=>o.status==='待成交'&&o.side==='buy').reduce((n,o)=>n+o.reserve,0);
  let mv=0;
  for(const instrument of s.instruments) {
    const visible=instrument.bars.filter(b=>b.d<=date),b=visible.at(-1),prev=visible.at(-2),raw=s.positions[instrument.code],stale=b.d!==date;
    const reservedShares=s.orders.filter(o=>o.code===instrument.code&&o.side==='sell'&&o.status==='待成交').reduce((n,o)=>n+o.qty,0);
    positions[instrument.code]={code:instrument.code,name:instrument.name,qty:raw.qty,cost:raw.qty?raw.cost/raw.qty/100:0,availableToday:raw.lots.filter(l=>l.day<date).reduce((n,l)=>n+l.qty,0),reservedShares,nextDayOrderable:raw.qty-reservedShares,
      marketValue:raw.qty*b.c/100,valuationDate:b.d,stale};mv+=raw.qty*b.c;
    valuations.push({code:instrument.code,name:instrument.name,date:b.d,price:b.c/100,stale,qty:raw.qty,marketValue:raw.qty*b.c/100,canOrder:!stale&&s.cursor<s.dates.length-1});
    symbols.push({code:instrument.code,name:instrument.name,tag:stale?'历史估值待更新':'组合历史回放',type:'stock',prevClose:prev.c/100,
      quote:{last:b.c/100,open:b.o/100,high:b.h/100,low:b.l/100,volume:b.volumeShares/100,amount:b.amount,volRatio:null},
      day:visible.map(r=>({d:r.d,o:r.o/100,h:r.h/100,l:r.l/100,c:r.c/100,v:r.volumeShares/100,amount:r.amount,...historyDisplayFields(r)})),min:[],depth:{asks:[],bids:[]},
      provenance:{daily:s.source,quote:'historical.replay',adjust:s.adjust,sourceDate:b.d,sourceTime:null,receivedAt:null,strategyEligible:false,valuationStale:stale,snapshotStart:s.dates[0],snapshotEnd:s.dates.at(-1)}});
  }
  return {available:true,mode:'historical',accountType:'portfolio',source:s.source,sourceId:historyBinding(s.source)?.id,adjust:s.adjust,id:s.id,revision:s.revision,code:s.code,codes:s.instruments.map(i=>i.code),name:s.name,date,dataHash:s.dataHash,cursor:s.cursor,remaining:s.dates.length-s.cursor-1,liveExecutionAllowed:false,
    cash:s.cash/100,availableCash:(s.cash-cashReserved)/100,reservedCash:cashReserved/100,initialCash:s.initialCash/100,positions,position:positions[s.code],valuations,
    total:(s.cash+mv)/100,mv:mv/100,pnl:(s.cash+mv-s.initialCash)/100,
    orders:s.orders.map(o=>({...o,price:o.price/100,reserve:o.reserve/100,fillPrice:o.fillPrice?o.fillPrice/100:null})),
    trades:s.trades.map(t=>({...t,price:t.price/100,amount:t.amount/100,fee:t.fee/100,fees:Object.fromEntries(Object.entries(t.fees).map(([k,v])=>[k,v/100]))})),flows:s.flows.map(f=>({...f,amount:f.amount/100,balance:f.balance/100})),
    lastAction:s.lastAction,rules:s.rules,updatedAt:s.updatedAt,orderOperations:s.orderOperations||[],integrity:audit(s),instructions:{enabled:!!s.instructions?.enabled,receipts:receipts(s)},strategy:{enabled:false,logs:[]},alignment:s.alignment,
    warning:'组合历史模拟：共用资金，各股T+1与预留独立；按已观测日期并集推进，缺行情的股票不委托、不成交，持仓用最近已知收盘估值并标日期。外部指令按股检查，每股同一时刻最多一笔待处理委托。未验证完整交易日历，不还原真实排队、滑点、分红送转与完整停牌/涨跌停规则；不运行组合策略源码或实时成交。',
    feed:{meta:{mode:'replay-'+s.id,source:(historyBinding(s.source)?.name||s.source)+' · 组合历史模拟',available:symbols.length,requested:symbols.length,executionAllowed:false,warnings:['组合日期 '+date+'；历史估值不是实时行情。',...valuations.filter(v=>v.stale).map(v=>v.code+'缺少'+date+'行情，沿用'+v.date+'收盘估值并禁止委托。')]},defaultSymbol:s.code,watchlist:s.instruments.map(i=>i.code),ticker:[],symbols}};
}

export function auditPortfolio(s,{auditSingle}) {
  const errors=[],check=(ok,msg)=>{if(!ok)errors.push(msg);};
  try {
    const codes=s.instruments.map(i=>i.code),date=portfolioDate(s),integer=v=>Number.isSafeInteger(v)&&v>=0;
    check(s.mode==='historical'&&validHistoryBinding(s),'组合账户类型或来源无效');
    check(codes.length>=2&&codes.length<=10&&new Set(codes).size===codes.length&&Object.keys(s.positions).length===codes.length&&codes.every(c=>Object.hasOwn(s.positions,c)),'组合股票与持仓映射无效');
    check(s.code===codes[0],'组合默认标的与固定股票池不一致');
    check(Number.isInteger(s.cursor)&&s.cursor>=20&&s.cursor<s.dates.length,'组合回放游标无效');
    check(s.dates.every((d,i)=>!i||d>s.dates[i-1]),'组合日期重复或倒序');check(portfolioHash(s)===s.dataHash,'固定行情快照校验失败');
    check(new Set(s.orders.map(o=>o.id)).size===s.orders.length,'委托ID重复');check(new Set(s.trades.map(t=>t.id)).size===s.trades.length,'成交ID重复');
    for(const error of auditOrderManagement(s))errors.push(error);
    check(s.orders.every(o=>codes.includes(o.code))&&s.trades.every(t=>codes.includes(t.code)),'委托或成交股票不在组合中');
    check(!s.strategy?.enabled,'组合内置自动策略尚不支持');
    check(s.instructions===undefined||typeof s.instructions.enabled==='boolean','外部指令接收状态无效');
    const receipts=s.instructions?.receipts||[];
    check(Array.isArray(receipts)&&receipts.length<=500&&new Set(receipts.map(r=>r.id)).size===receipts.length,'外部指令回执无效或重复');
    for(const receipt of receipts) {
      check(receipt.hash===hash(receipt.instruction)&&receipt.id===receipt.instruction.instruction_id,'指令内容校验失败');
      if(receipt.accepted) {
        const order=s.orders.find(o=>o.id===receipt.orderId),input=receipt.instruction;
        check(!!order&&order.instructionId===receipt.id&&order.code===input.code&&order.strategyId===input.strategy_id&&order.strategyVersion===input.strategy_version&&order.signalId===input.signal_id&&order.side===input.side&&order.qty===input.quantity&&order.price===Math.round(input.limit_price*100),'指令回执与委托关联不一致');
        check(input.data_hash===s.dataHash&&order?.submittedDate===input.signal_date,'指令日期或快照与委托不一致');
      }else check(!receipt.orderId,'拒绝回执不应关联委托');
    }
    for(const order of s.orders.filter(o=>o.instructionId))check(receipts.some(r=>r.accepted&&r.orderId===order.id&&r.id===order.instructionId),'外部委托缺少接收回执');
    let cash=s.initialCash;const trades=[...s.trades].reverse(),flows=[...s.flows].reverse();check(trades.length===flows.length,'成交与资金流水数量不一致');
    for(const [index,t] of trades.entries()) {
      const delta=t.side==='buy'?-(t.amount+t.fee):t.amount-t.fee;cash+=delta;
      const f=flows[index];check(f?.amount===delta&&f?.balance===cash&&f?.date===t.date&&f?.code===t.code&&f?.orderId===t.id,'组合资金流水与成交不一致');check(integer(cash),'组合现金无效或为负');
    }
    check(integer(s.initialCash)&&integer(s.cash)&&cash===s.cash,'余额与资金流水不一致');
    check(s.orders.filter(o=>o.side==='buy'&&o.status==='待成交').reduce((n,o)=>n+o.reserve,0)<=cash,'组合预留资金超过现金');
    for(const code of codes) {
      const projection=singleProjection(s,code),stockTrades=s.trades.filter(t=>t.code===code),stockOrders=s.orders.filter(o=>o.code===code);
      // Virtual cash only isolates per-symbol ledger checks; actual cash is reconciled globally above.
      const virtualInitial=s.initialCash+stockTrades.filter(t=>t.side==='buy').reduce((n,t)=>n+t.amount+t.fee,0)+stockOrders.filter(o=>o.status==='待成交').reduce((n,o)=>n+o.reserve,0);
      let virtualCash=virtualInitial;const virtualFlows=[];
      for(const t of [...stockTrades].reverse()){const delta=t.side==='buy'?-(t.amount+t.fee):t.amount-t.fee;virtualCash+=delta;virtualFlows.unshift({date:t.date,amount:delta,balance:virtualCash});}
      // Original instruction hashes bind to the complete portfolio snapshot and are checked above,
      // not against this virtual single-stock projection used solely for ledger arithmetic.
      const result=auditSingle({...projection,dataHash:historySnapshotHash(projection.bars,s.source),initialCash:virtualInitial,cash:virtualCash,trades:stockTrades,orders:stockOrders,flows:virtualFlows},{instructionAudit:false});
      for(const e of result.errors)errors.push(code+'：'+e);
      check(projection.bars[projection.cursor]?.d<=date,'组合估值日期无效');
    }
  }catch{errors.push('组合账本结构异常，无法核对');}
  return {ok:errors.length===0,errors:[...new Set(errors)],scope:'组合资金及逐股账本内部核对；非券商对账或完整交易日历认证'};
}

export function exportPortfolio(s,view,{audit}) {
  const equity=[],quantities=Object.fromEntries(s.instruments.map(i=>[i.code,0])),trades=[...s.trades].reverse();let cash=s.initialCash,index=0,peak=s.initialCash,maxDrawdown=0;
  for(const date of s.dates.slice(0,s.cursor+1)) {
    while(index<trades.length&&trades[index].date<=date){const t=trades[index++];cash+=t.side==='buy'?-(t.amount+t.fee):t.amount-t.fee;quantities[t.code]+=t.side==='buy'?t.qty:-t.qty;}
    let mv=0;const staleValuations=[];
    for(const i of s.instruments){const b=knownBar(i,date);if(quantities[i.code]){if(!b)throw Error('持仓缺少已知估值');mv+=quantities[i.code]*b.c;if(b.d!==date)staleValuations.push({code:i.code,date:b.d});}}
    const total=cash+mv;peak=Math.max(peak,total);const drawdown=peak?(peak-total)/peak:0;maxDrawdown=Math.max(maxDrawdown,drawdown);
    equity.push({date,cash:cash/100,sharesByCode:{...quantities},marketValue:mv/100,total:total/100,drawdown,staleValuations});
  }
  const {feed,...account}=view;return {schema:'paper.ledger.v1',mode:'historical',accountType:'portfolio',liveExecutionAllowed:false,account,integrity:audit(s),equity,maxDrawdown,note:'组合历史模型账本；仅导出已观测日期，旧价估值标注来源日期，不是实时收益或业绩认证。'};
}
