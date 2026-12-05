// Historical paper execution only. No broker, account, quote subscription or order APIs.
import {existsSync,readFileSync,writeFileSync,renameSync,mkdirSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {EXAMPLE_STRATEGY,configureReplayStrategy,evaluateReplayStrategy} from './replay-strategy.mjs';
import {normalizeInstruction,instructionHash,instructionDecision,instructionReceipts,configureInstructions,instructionContract} from './paper-instructions.mjs';
import {auditReplay,accountSummary,exportReplay} from './paper-account.mjs';
import {isPortfolio,newPortfolio,portfolioView,portfolioOrder,stepPortfolio,portfolioInstructionContext} from './paper-portfolio.mjs';
import {manageReplayOrder,batchReplayOrders,orderOperationImpact,recordOrderOperation} from './paper-order-management.mjs';
import {historySource,historyBinding,historySnapshotHash,historyDisplayFields} from './paper-history-sources.mjs';

const copy=v=>structuredClone(v);
const money=v=>Math.round(v);
const cents=v=>{
  if(typeof v!=='number'||!Number.isFinite(v)||v<=0||v>1000000||Math.abs(v*100-Math.round(v*100))>1e-5)throw Error('价格必须为正数且精确到分');
  return Math.round(v*100);
};
const pending=o=>o.status==='待成交';
export const REPLAY_RULES=Object.freeze({commission:.00025,minCommissionCents:500,transfer:.00001,sellStamp:.0005,lot:100,volumeCap:.01,model:'next-observed-day-open.v1'});
export function replayFee(side,amount) {
  const commission=Math.max(money(amount*REPLAY_RULES.commission),500),transfer=money(amount*REPLAY_RULES.transfer),stamp=side==='sell'?money(amount*REPLAY_RULES.sellStamp):0;
  return {commission,transfer,stamp,total:commission+transfer+stamp};
}
export function validateReplaySymbol(symbol,today) {
  if(!symbol || !/^(00|30|60)\d{4}$/.test(symbol.code) || /ST|退/i.test(symbol.name) || !historyBinding(symbol.provenance?.daily) || symbol.provenance.adjust!=='none')throw Error('历史模拟仅支持已接入来源的不复权沪深普通A股日线，ST/退市类暂不支持；通达信与新浪数据分别保存');
  if(!Array.isArray(symbol.day)||symbol.day.length>20000)throw Error('回放历史无效');
  const bars=symbol.day.filter(b=>b.d<today).map(b=>{
    if(!/^\d{4}-\d{2}-\d{2}$/.test(b.d)||new Date(b.d).toISOString().slice(0,10)!==b.d)throw Error('回放日期无效');
    const [o,h,l,c]=[b.o,b.h,b.l,b.c].map(cents);
    if(h<Math.max(o,c)||l>Math.min(o,c)||h<l||!Number.isFinite(b.v)||b.v<0)throw Error('回放OHLC/成交量无效');
    const volumeShares=Math.round(b.v*100);
    if(!Number.isSafeInteger(volumeShares)||Math.abs(volumeShares-b.v*100)>1e-4)throw Error('日成交量无法换算为整数股');
    return {d:b.d,o,h,l,c,volumeShares,amount:b.amount??null,...historyDisplayFields(b)};
  });
  if(bars.length<25 || bars.some((b,i)=>i>0&&b.d<=bars[i-1].d))throw Error('至少需要25根不重复、按日期递增的过去日线');
  return bars;
}
export function newReplay(symbol,{today,startDate,id=randomUUID(),timestamp=new Date().toISOString()}={}) {
  const bars=validateReplaySymbol(symbol,today);
  const cursor=startDate?bars.findIndex(b=>b.d===startDate):Math.max(20,bars.length-61);
  if(cursor<20||cursor>=bars.length-1)throw Error('起始日需有20根预热历史，且后面至少有一根可推进日线');
  return {schema:'paper-replay.v1',id,revision:1,mode:'historical',source:symbol.provenance.daily,adjust:'none',code:symbol.code,name:symbol.name,
    dataHash:historySnapshotHash(bars,symbol.provenance.daily),bars,cursor,initialCash:100000000,cash:100000000,position:{qty:0,cost:0,lots:[]},orders:[],trades:[],flows:[],
    createdAt:timestamp,updatedAt:timestamp,lastAction:'新建独立历史模拟账户',rules:{...REPLAY_RULES},strategy:{...EXAMPLE_STRATEGY,enabled:false,lastDate:null,logs:[]},instructions:{enabled:false,receipts:[]}};
}
export function reserved(s) {
  return {cash:s.orders.filter(o=>pending(o)&&o.side==='buy').reduce((n,o)=>n+o.reserve,0),shares:s.orders.filter(o=>pending(o)&&o.side==='sell').reduce((n,o)=>n+o.qty,0)};
}
export function replayOrder(state,{side,price,qty,id=randomUUID()}={}) {
  const s=copy(state),b=s.bars[s.cursor];
  if(s.cursor>=s.bars.length-1)throw Error('回放已到历史末尾，无法提交下一日委托');
  if(!['buy','sell'].includes(side))throw Error('请选择买入或卖出');
  if(!Number.isInteger(qty)||qty<100||qty%100!==0||qty>10000000)throw Error('本模型仅支持100股整数倍委托');
  const px=cents(price),band=s.code.startsWith('30')?.2:.1;
  if(px<Math.round(b.c*(1-band))||px>Math.round(b.c*(1+band)))throw Error('超出模拟保护价格区间；该区间不代替交易所实际涨跌停规则');
  if(s.orders.length>=500)throw Error('本次回放已达500笔委托上限，请新建回放');
  const held=reserved(s),reserve=side==='buy'?px*qty+replayFee('buy',px*qty).total:0;
  if(side==='buy'&&reserve>s.cash-held.cash)throw Error('可用资金不足（已扣除待成交委托预留）');
  if(side==='sell'&&qty>s.position.qty-held.shares)throw Error('可委托持仓不足（已扣除待卖预留）；当日买入只能排队到下一日');
  s.orders.unshift({id,code:s.code,name:s.name,side,price:px,qty,reserve,status:'待成交',submittedDate:b.d,filled:0,note:'下一已观测交易日开盘尝试；未成交则当日失效'});
  s.lastAction='已预留'+(side==='buy'?'资金':'股票')+'，等待下一日开盘';return s;
}
export function cancelReplay(state,id) {
  const s=copy(state),o=s.orders.find(o=>o.id===id);
  if(!o||!pending(o))throw Error('该委托已结束或不存在，未重复撤单');
  o.status='已撤单';o.reserve=0;o.note='预留已释放';s.lastAction='委托已撤销，预留已释放';return s;
}
export function stepReplay(state) {
  const s=copy(state);if(s.cursor>=s.bars.length-1)throw Error('已到回放末尾');
  const prior=s.bars[s.cursor],bar=s.bars[++s.cursor],band=s.code.startsWith('30')?.2:.1;
  const protectedDay=bar.volumeShares<=0||bar.h===bar.l||Math.abs(bar.o/prior.c-1)>band+.002;
  let usedVolume=0,filled=0;
  for(const o of [...s.orders].reverse().filter(pending)) {
    let reason=protectedDay?'零成交/单一价/异常跳空，模型无法核实成交条件':null;
    if(o.submittedDate>=bar.d)reason='禁止同日或倒序成交';
    if(!reason && !(o.side==='buy'?bar.o<=o.price:bar.o>=o.price))reason='下一日开盘价未满足限价；不使用当日高低价追溯撮合';
    if(!reason && usedVolume+o.qty>Math.floor(bar.volumeShares*REPLAY_RULES.volumeCap/100)*100)reason='超过该日成交量1%的模型容量上限';
    const amount=bar.o*o.qty,fees=replayFee(o.side,amount);
    if(!reason&&o.side==='buy'&&s.cash<amount+fees.total)reason='成交资金不足';
    if(!reason&&o.side==='sell'&&s.position.lots.filter(l=>l.day<bar.d).reduce((n,l)=>n+l.qty,0)<o.qty)reason='T+1：当日买入持仓尚不可成交卖出';
    o.reserve=0;
    if(reason){o.status='已失效';o.note=reason;continue;}
    if(o.side==='buy') {
      s.cash-=amount+fees.total;s.position.cost+=amount+fees.total;s.position.qty+=o.qty;s.position.lots.push({day:bar.d,qty:o.qty});
    } else {
      s.cash+=amount-fees.total;s.position.cost=money(s.position.cost*(s.position.qty-o.qty)/s.position.qty);s.position.qty-=o.qty;
      let remaining=o.qty;
      for(const lot of s.position.lots){if(lot.day>=bar.d)continue;const take=Math.min(lot.qty,remaining);lot.qty-=take;remaining-=take;}
      s.position.lots=s.position.lots.filter(l=>l.qty>0);
    }
    usedVolume+=o.qty;filled++;o.status='已成交';o.filled=o.qty;o.fillPrice=bar.o;o.fillDate=bar.d;o.note='历史下一日开盘模型成交，不代表真实排队或实时成交';
    s.trades.unshift({id:o.id,code:s.code,name:s.name,side:o.side,qty:o.qty,price:bar.o,amount,fee:fees.total,fees,date:bar.d,model:REPLAY_RULES.model,...(o.strategyId?{strategyId:o.strategyId,signalId:o.signalId}:{}),...(o.instructionId?{instructionId:o.instructionId,strategyVersion:o.strategyVersion}:{})});
    s.flows.unshift({date:bar.d,type:o.side==='buy'?'模拟买入':'模拟卖出',amount:o.side==='buy'?-(amount+fees.total):amount-fees.total,balance:s.cash});
  }
  s.lastAction=`推进到${bar.d}，模型成交${filled}笔`+(protectedDay?'；该日成交保护生效':'');return s;
}
export function replayView(s) {
  if(!s)return {available:false,mode:'historical',liveExecutionAllowed:false};
  if(isPortfolio(s))return portfolioView(s,{audit:auditReplay,receipts:instructionReceipts});
  const b=s.bars[s.cursor],prev=s.bars[s.cursor-1],held=reserved(s),day=s.bars.slice(0,s.cursor+1).map(b=>({d:b.d,o:b.o/100,h:b.h/100,l:b.l/100,c:b.c/100,v:b.volumeShares/100,amount:b.amount,...historyDisplayFields(b)}));
  const symbol={code:s.code,name:s.name,tag:'历史回放',type:'stock',prevClose:prev.c/100,quote:{last:b.c/100,open:b.o/100,high:b.h/100,low:b.l/100,volume:b.volumeShares/100,amount:b.amount,volRatio:null},day,min:[],depth:{asks:[],bids:[]},
    provenance:{daily:s.source,quote:'historical.replay',adjust:s.adjust,sourceDate:b.d,sourceTime:null,receivedAt:null,strategyEligible:false,snapshotStart:s.bars[0].d,snapshotEnd:s.bars.at(-1).d}};
  const mv=b.c*s.position.qty,total=s.cash+mv;
  return {available:true,mode:'historical',accountType:'single',source:s.source,sourceId:historyBinding(s.source)?.id,adjust:s.adjust,id:s.id,revision:s.revision,code:s.code,codes:[s.code],name:s.name,date:b.d,dataHash:s.dataHash,cursor:s.cursor,remaining:s.bars.length-s.cursor-1,liveExecutionAllowed:false,
    cash:s.cash/100,availableCash:(s.cash-held.cash)/100,reservedCash:held.cash/100,initialCash:s.initialCash/100,position:{qty:s.position.qty,availableToday:s.position.lots.filter(l=>l.day<b.d).reduce((n,l)=>n+l.qty,0),reservedShares:held.shares,
      nextDayOrderable:s.position.qty-held.shares,cost:s.position.qty?s.position.cost/s.position.qty/100:0},total:total/100,mv:mv/100,pnl:(total-s.initialCash)/100,
    orders:s.orders.map(o=>({...o,price:o.price/100,reserve:o.reserve/100,fillPrice:o.fillPrice?o.fillPrice/100:null})),
    trades:s.trades.map(t=>({...t,price:t.price/100,amount:t.amount/100,fee:t.fee/100,fees:Object.fromEntries(Object.entries(t.fees).map(([k,v])=>[k,v/100]))})),flows:s.flows.map(f=>({...f,amount:f.amount/100,balance:f.balance/100})),
    lastAction:s.lastAction,rules:s.rules,updatedAt:s.updatedAt,recovery:s.recovery||null,orderOperations:s.orderOperations||[],
    integrity:auditReplay(s),instructions:{enabled:!!s.instructions?.enabled,receipts:instructionReceipts(s)},
    strategy:s.strategy?{...s.strategy,logs:s.strategy.logs.map(log=>{
      const o=s.orders.find(o=>o.id===log.orderId),t=s.trades.find(t=>t.id===log.orderId);
      return {...log,orderStatus:o?.status||null,orderNote:o?.note||null,fillDate:t?.date||null,fillPrice:t?t.price/100:null};
    })}:{...EXAMPLE_STRATEGY,enabled:false,lastDate:null,logs:[]},
    warning:'单股历史回放：收盘后委托，下一已观测日开盘尝试，全额或失效；T+1、预留与费用已建模。交易日历、历史ST/涨跌停、真实盘口排队、滑点、分红送转尚未还原，盈亏仅供模型练习。未来K线不在此回放接口返回。',
    feed:{meta:{mode:'replay-'+s.id,source:(historyBinding(s.source)?.name||s.source)+' · 历史回放（模拟成交）',poolVersion:null,sourceRevision:null,available:1,requested:1,executionAllowed:false,warnings:['当前历史回放使用固定快照，刷新采集不会改写该账户的历史路径。']},defaultSymbol:s.code,watchlist:[s.code],ticker:[],symbols:[symbol]}};
}

export function createPaperReplay({projectRoot,market,now=()=>new Date()}) {
  const runtime=join(projectRoot,'outputs/live-market-data/paper-replay');
  const read=path=>existsSync(path)?JSON.parse(readFileSync(path,'utf8')):null;
  const atomic=(path,v)=>{mkdirSync(runtime,{recursive:true});const temp=path+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(v,null,2));renameSync(temp,path);};
  const load=()=>{
    const active=read(join(runtime,'active.json'));if(!active)return null;
    if(!/^[0-9a-f-]{36}$/.test(active.id))throw Error('回放账户索引无效');
    const s=read(join(runtime,active.id+'.json'));if(!s||!['paper-replay.v1','paper-portfolio.v1'].includes(s.schema)||s.id!==active.id||!Number.isInteger(s.revision))throw Error('回放账户文件无效，请保留文件后新建回放');return s;
  };
  const requireHealthy=s=>{const audit=auditReplay(s);if(!audit.ok)throw Error('账本核对失败，已阻止操作：'+audit.errors.join('；'));};
  function status(){return replayView(load());}
  function begin(body) {
    const source=historySource(body.source);
    if(!source)throw Error('先选择独立历史日线来源（新浪或通达信），再新建历史模拟；综合观察数据不可直接成交');
    const previous=load();
    if(previous && (body.expected_revision!==previous.revision||body.expected_id!==previous.id))throw Error('已有回放状态变化，请刷新后新建；旧回放将保留');
    const perStock=['a-share-unified','a-share-2026'].includes(source.id);
    const data=perStock?null:market.get(source.id);
    const find=code=>perStock?market.get(source.id,{code}).symbols.find(i=>i.code===code):data.symbols.find(i=>i.code===code);
    const bound=symbol=>{if(symbol.provenance?.daily!==source.provider||symbol.provenance?.adjust!==source.adjust)throw Error('行情与所选来源或复权口径不一致，未创建账户');return symbol;};
    const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(now());
    let s;
    if(Object.hasOwn(body,'codes')) {
      if(!Array.isArray(body.codes)||body.codes.length<2||body.codes.length>10||new Set(body.codes).size!==body.codes.length||body.codes.some(c=>typeof c!=='string'||!/^\d{6}$/.test(c)))throw Error('组合需选择2—10只不重复的六位股票代码');
      const symbols=body.codes.map(code=>{const found=find(code);if(!found)throw Error(code+'尚无当前版本的'+source.name+'，请先获取该来源数据');return bound(found);});
      s=newPortfolio(symbols,{today,startDate:body.start_date,timestamp:now().toISOString(),validate:validateReplaySymbol,rules:REPLAY_RULES});
    }else {
      const symbol=find(body.code);if(!symbol)throw Error('所选股票尚无当前版本的'+source.name+'，请先获取该来源数据');bound(symbol);
      s=newReplay(symbol,{today,startDate:body.start_date,timestamp:now().toISOString()});
    }
    requireHealthy(s);
    atomic(join(runtime,s.id+'.json'),s);atomic(join(runtime,'active.json'),{id:s.id});return replayView(s);
  }
  function action(body) {
    const old=load();if(!old||body.id!==old.id||body.expected_revision!==old.revision)throw Error('回放状态已变化或账户不存在，请刷新后重试');
    requireHealthy(old);
    if(body.action==='preview-batch-orders') {
      const date=isPortfolio(old)?old.dates[old.cursor]:old.bars[old.cursor].d;
      const proposed=batchReplayOrders(old,body,{cancel:cancelReplay,date,now:now().toISOString()});
      requireHealthy(proposed);
      return {...replayView(old),batchPreview:orderOperationImpact(old,proposed,{operation:body.operation,ids:body.order_ids,date})};
    }
    let next;
    if(body.action==='order') {
      if(isPortfolio(old))next=portfolioOrder(old,{code:body.code,side:body.side,price:body.price,qty:body.qty},{order:replayOrder});
      else {if(body.code!==undefined&&body.code!==old.code)throw Error('股票与当前单股账户不一致');next=replayOrder(old,{side:body.side,price:body.price,qty:body.qty});}
    }
    else if(body.action==='cancel')next=cancelReplay(old,body.order_id);
    else if(body.action==='batch-orders')next=batchReplayOrders(old,body,{cancel:cancelReplay,date:isPortfolio(old)?old.dates[old.cursor]:old.bars[old.cursor].d,now:now().toISOString()});
    else if(['amend-order','archive-order','restore-order'].includes(body.action))next=manageReplayOrder(old,body,{
      place:(s,order)=>isPortfolio(s)?portfolioOrder(s,order,{order:replayOrder}):replayOrder(s,{side:order.side,price:order.price,qty:order.qty}),
      cancel:cancelReplay,date:isPortfolio(old)?old.dates[old.cursor]:old.bars[old.cursor].d,now:now().toISOString(),
    });
    else if(body.action==='step')next=isPortfolio(old)?stepPortfolio(old,{step:stepReplay}):stepReplay(evaluateReplayStrategy(old,{order:replayOrder,reserved,fee:replayFee}));
    else if(body.action==='strategy-config') {
      if(isPortfolio(old)&&body.enabled)throw Error('组合账户本批仅支持手工委托，自动策略待独立适配');
      if(body.enabled&&old.instructions?.enabled)throw Error('先关闭外部指令接收，再启用内置策略');
      next=configureReplayStrategy(old,body);
    }
    else if(body.action==='instruction-config') {
      next=configureInstructions(old,body);
    }
    else if(body.action==='strategy-evaluate') {
      if(isPortfolio(old))throw Error('组合账户本批不运行单股示例策略');
      if(!old.strategy?.enabled)throw Error('请先启用历史示例策略');
      next=evaluateReplayStrategy(old,{order:replayOrder,reserved,fee:replayFee});
    }
    else throw Error('不支持的历史模拟操作');
    next.revision=old.revision+1;next.updatedAt=now().toISOString();
    if(['order','cancel','amend-order','archive-order','restore-order','batch-orders'].includes(body.action))next=recordOrderOperation(old,next,body,{date:isPortfolio(old)?old.dates[old.cursor]:old.bars[old.cursor].d,now:next.updatedAt});
    requireHealthy(next);atomic(join(runtime,next.id+'.json'),next);return replayView(next);
  }
  function external(body,{preview=false}={}) {
    if(!body||Array.isArray(body)||Object.keys(body).length!==3||Object.keys(body).some(k=>!['account_id','expected_revision','instruction'].includes(k)))throw Error('请提供账户、版本和完整模拟指令');
    if(typeof body.account_id!=='string'||!Number.isSafeInteger(body.expected_revision)||body.expected_revision<1)throw Error('账户或版本无效');
    const input=normalizeInstruction(body.instruction),hash=instructionHash(input),old=load();
    if(!old||body.account_id!==old.id)throw Error('指令账户不是当前账户，请读取账户后重试');
    requireHealthy(old);
    const previous=old.instructions?.receipts.find(r=>r.instruction.instruction_id===input.instruction_id);
    if(previous) {
      if(previous.hash!==hash)throw Error('该指令ID已用于不同内容，禁止重用');
      return {...replayView(old),instructionReceipt:instructionReceipts(old).find(r=>r.id===previous.id),duplicate:true,preview};
    }
    if(body.expected_revision!==old.revision)throw Error('回放状态已变化，请重新读取账户并预检');
    if((old.instructions?.receipts.length||0)>=500)throw Error('本账户已达500条指令回执上限，请保留记录后新建账户');
    const multi=isPortfolio(old);
    const result=instructionDecision(old,input,{order:multi?(s,order)=>portfolioOrder(s,{...order,code:input.code},{order:replayOrder}):replayOrder,reserved,fee:replayFee,portfolioContext:multi?portfolioInstructionContext:null});
    const receipt={id:input.instruction_id,hash,instruction:input,accepted:result.accepted,code:result.code,reason:result.reason,risk:result.risk||null,orderId:result.accepted?'I-'+hash:null,receivedAt:now().toISOString(),date:multi?old.dates[old.cursor]:old.bars[old.cursor].d};
    if(preview)return {...replayView(old),instructionReceipt:receipt,duplicate:false,preview:true};
    const next=result.accepted?result.next:copy(old);
    if(result.accepted)Object.assign(next.orders.find(o=>o.id===receipt.orderId),{instructionId:input.instruction_id,strategyId:input.strategy_id,strategyVersion:input.strategy_version,signalId:input.signal_id});
    next.instructions={enabled:!!old.instructions?.enabled,receipts:[...(old.instructions?.receipts||[]),receipt]};
    next.revision=old.revision+1;next.updatedAt=receipt.receivedAt;next.lastAction='外部指令 '+receipt.id+'：'+receipt.reason;
    // One atomic account write persists the receipt together with reservations and order.
    requireHealthy(next);atomic(join(runtime,next.id+'.json'),next);
    return {...replayView(next),instructionReceipt:instructionReceipts(next).at(-1),duplicate:false,preview:false};
  }
  function accounts() {
    if(!existsSync(runtime))return {accounts:[],activeId:null};
    const files=readdirSync(runtime).filter(f=>/^[0-9a-f-]{36}\.json$/.test(f));
    if(files.length>500)throw Error('历史账户超过500个，请先归档备份后管理');
    const rows=files.map(f=>{try{return accountSummary(read(join(runtime,f)));}catch{return {id:f.slice(0,-5),integrity:{ok:false,errors:['文件不可读']}};}});
    rows.sort((a,b)=>String(b.updatedAt||'').localeCompare(String(a.updatedAt||'')));
    const activeId=read(join(runtime,'active.json'))?.id||null;
    let activeRevision=null;
    if(typeof activeId==='string'&&/^[0-9a-f-]{36}$/.test(activeId)){try{activeRevision=read(join(runtime,activeId+'.json'))?.revision??null;}catch{}}
    return {activeId,activeRevision,accounts:rows};
  }
  function restore(body) {
    const index=accounts();
    if((body.expected_id??null)!==index.activeId||(body.expected_revision??null)!==index.activeRevision)throw Error('当前账户已变化，请刷新账户列表后重试');
    if(typeof body.account_id!=='string'||!/^[0-9a-f-]{36}$/.test(body.account_id))throw Error('账户标识无效');
    const target=read(join(runtime,body.account_id+'.json'));if(!target||target.id!==body.account_id)throw Error('历史账户不存在');
    requireHealthy(target);
    // Restoring an account pauses both automation channels and clears their queued orders.
    let next=configureInstructions(target,{enabled:false});
    next=configureReplayStrategy(next,{strategy_id:EXAMPLE_STRATEGY.id,enabled:false});
    next.revision=target.revision+1;next.updatedAt=now().toISOString();next.lastAction='已恢复历史账户；自动策略与外部接收均暂停，手工委托保留';
    requireHealthy(next);atomic(join(runtime,next.id+'.json'),next);atomic(join(runtime,'active.json'),{id:next.id});return replayView(next);
  }
  function exportAccount() {const s=load();if(!s)throw Error('当前没有模拟账户');return exportReplay(s,replayView(s));}
  return {status,begin,action,accounts,restore,exportAccount,instructionContract,previewInstruction:body=>external(body,{preview:true}),submitInstruction:body=>external(body)};
}
