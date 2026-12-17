// Local paper execution model. No brokerage SDK, network calls, credentials or real orders.
import {randomUUID,createHash} from 'node:crypto';
import {replayFee} from './paper-replay.mjs';
import {SNAPSHOT_POLICY,normalizeSnapshotBatch,snapshotPhase} from './paper-snapshot.mjs';
const clone=v=>structuredClone(v),open=o=>['待成交','部分成交'].includes(o.status);
export const PAPER_LIMITS=Object.freeze({orderBudget:.2,symbolExposure:.4,grossExposure:.9,dailyLoss:.05,maxQuoteAgeMs:15000,futureToleranceMs:2000,marketProtection:.005,maxOrders:1000,maxTrades:5000,maxRequests:5000});
const cents=value=>{if(typeof value!=='number'||!Number.isFinite(value)||value<=0||value>1000000||Math.abs(value*100-Math.round(value*100))>1e-5)throw Error('价格必须为正数，精确到分');return Math.round(value*100);};
const integer=(n,min=0,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
export const paperDay=time=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date(time));
const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])):value;
export const paperHash=value=>createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
const policy=s=>({source:s.source,sourceBinding:s.sourceBinding,metadataVerified:s.metadataVerified,initialCash:s.initialCash,instruments:s.instruments,risk:s.risk,...(s.executionPolicy?{executionPolicy:s.executionPolicy}:{}),...(s.accountSetup?{accountSetup:s.accountSetup,accountName:s.accountName}:{})});
export const paperPolicyHash=s=>paperHash(policy(s));
const zeroFees=()=>({commission:0,transfer:0,stamp:0,total:0});
export const openPaperOrders=s=>s.orders.filter(open);
export function paperReservation(s) {
  let cash=0;const shares={};
  for(const order of openPaperOrders(s))if(order.side==='buy')cash+=order.reserve;else shares[order.code]=(shares[order.code]||0)+order.qty-order.filled;
  return {cash,shares};
}
function orderReserve(order) {
  if(!open(order)||order.side!=='buy')return 0;
  const amount=order.cap*(order.qty-order.filled);
  return amount+replayFee('buy',order.notional+amount).total-order.fees.total;
}
export function paperEquity(s) {
  let mv=0;for(const [code,p] of Object.entries(s.positions)){const quote=s.quotes[code];if(p.qty&&!quote)throw Error('持仓缺少已知估值，不能计算权益');mv+=p.qty*(quote?.last||0);}
  return {mv,total:s.cash+mv,pnl:s.cash+mv-s.initialCash};
}
export function newPaperExecution(options={}) {return initializePaperExecution(options,false);}
export function newEmptyPaperExecution({provider,initialCash,time}={}) {
  return initializePaperExecution({source:'external',codes:[],executionPolicy:SNAPSHOT_POLICY,provider,initialCash,time},true);
}
function initializePaperExecution({source='virtual',codes=['SIM001','SIM002','SIM003'],initialCash=1000000,id=randomUUID(),time='2026-12-02T01:30:00.000Z',executionPolicy,provider='sina'},emptyDynamic) {
  if(!['virtual','external'].includes(source))throw Error('数据来源无效');
  if(!Array.isArray(codes)||(!codes.length&&!(emptyDynamic===true&&source==='external'&&executionPolicy===SNAPSHOT_POLICY))||codes.length>50||new Set(codes).size!==codes.length||codes.some(code=>typeof code!=='string'||!(source==='virtual'?/^SIM\d{3}$/:/^(00|30|60)\d{4}$/).test(code)))throw Error('请选择1—50只符合来源的股票，虚拟样本代码为SIM加三位数字');
  if(typeof initialCash!=='number'||!Number.isFinite(initialCash)||initialCash<1000||initialCash>100000000||Math.abs(initialCash*100-Math.round(initialCash*100))>1e-5)throw Error('初始模拟资金需在1000元至1亿元之间，精确到分');const cash=Math.round(initialCash*100);
  if(!Number.isFinite(Date.parse(time)))throw Error('模拟时钟无效');
  const s={schema:'paper.execution.v1',id,revision:1,source,sourceBinding:source==='virtual'?'virtual.generator.v1':'external.pending-verification',clock:new Date(time).toISOString(),initialCash:cash,cash,dayOpeningEquity:cash,day:paperDay(time),
    instruments:codes.map((code,i)=>({code,name:source==='virtual'?'虚拟样本'+(i+1):code,lot:100,tick:1})),positions:Object.fromEntries(codes.map(code=>[code,{qty:0,cost:0,lots:[]}])),quotes:{},orders:[],trades:[],flows:[],events:[],requests:[],signals:[],equityHistory:[],eventCounter:0,virtualStep:0,
    risk:{...PAPER_LIMITS},metadataVerified:source==='virtual',tradingEnabled:source==='virtual',signalsEnabled:false,halted:false,haltReason:null,running:false,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),lastAction:'已新建独立'+(source==='virtual'?'虚拟演练':'外部行情待接入')+'账户'};
  if(source==='virtual')for(const [i,code] of codes.entries())s.quotes[code]={code,last:1000+i*1000,bid:999+i*1000,ask:1001+i*1000,bidSize:1000,askSize:1000,availableVolume:500,lowerLimit:Math.round((1000+i*1000)*.9),upperLimit:Math.round((1000+i*1000)*1.1),status:'trading',phase:'continuous',sourceTime:s.clock,receivedAt:s.clock,sequence:0,source:s.sourceBinding,volumeUnit:'share'};
  if(executionPolicy!==undefined){if(source!=='external'||executionPolicy!==SNAPSHOT_POLICY||!['sina','tencent'].includes(provider))throw Error('报价模型参数无效');s.executionPolicy=executionPolicy;s.sourceBinding=`external.public-snapshot.${provider}.v1`;s.metadataVerified=false;}
  s.policyHash=paperHash(policy(s));return s;
}
function quoteProblem(s,code,now=s.clock) {
  const q=s.quotes[code];if(!q)return '尚未收到该股行情';
  if(s.executionPolicy&&s.lastSnapshot?.rejected?.some(r=>r.code===code))
    return '本轮行情未通过核验，等待新报价';
  const age=Date.parse(now)-Date.parse(q.sourceTime);if(age>s.risk.maxQuoteAgeMs||age< -s.risk.futureToleranceMs)return '行情已过期或源时钟超前';
  if(q.status!=='trading'||q.phase!=='continuous')return '证券状态或交易阶段不允许连续撮合';
  if(paperDay(q.sourceTime)!==s.day)return '行情日期与当前模拟日不一致';
  if(s.executionPolicy===SNAPSHOT_POLICY&&snapshotPhase(now,[paperDay(now)])!=='continuous')return '当前不在本报价模型支持的连续交易时段';
  return null;
}
export function paperOrder(s,{code,side,type='limit',price,qty,tif='DAY',strategyId=null,signalId=null,intentId=null,expiresAt=null},now=s.clock) {
  if(s.halted||!s.tradingEnabled)throw Error(s.halted?'风控暂停：'+s.haltReason:'新委托接收未开启');
  if(!s.instruments.some(i=>i.code===code)||!['buy','sell'].includes(side)||!['limit','market'].includes(type)||!['DAY','IOC'].includes(tif))throw Error('股票、方向、类型或有效期无效');
  const problem=quoteProblem(s,code,now);if(problem)throw Error(problem);
  if(expiresAt!==null&&(!strategyId||!Number.isFinite(Date.parse(expiresAt))||Date.parse(expiresAt)<=Date.parse(now)))throw Error('策略委托有效期无效或已经结束');
  if(s.orders.length>=s.risk.maxOrders)throw Error('委托已达账户上限，请导出并新建账户');
  const held=paperReservation(s),position=s.positions[code],sellable=position.lots.filter(l=>l.day<s.day).reduce((n,l)=>n+l.qty,0)-(held.shares[code]||0);
  if(!integer(qty,1,10000000)||(qty%100!==0&&!(side==='sell'&&qty===sellable)))throw Error('买入需100股整数倍；零股仅允许一次性卖出全部可卖数量');
  if(side==='sell'&&qty>sellable)throw Error('T+1可卖持仓不足或已被其他挂单预留');
  const q=s.quotes[code];
  const cap=type==='limit'?cents(price):side==='buy'?Math.min(q.upperLimit,Math.ceil(q.ask*(1+s.risk.marketProtection))):Math.max(q.lowerLimit,Math.floor(q.bid*(1-s.risk.marketProtection)));
  if(cap<q.lowerLimit||cap>q.upperLimit)throw Error('委托价超出本次行情明确提供的价格边界');
  const order={id:randomUUID(),code,name:s.instruments.find(i=>i.code===code).name,side,type,tif:type==='market'?'IOC':tif,price:type==='limit'?cap:null,cap,qty,filled:0,notional:0,fees:zeroFees(),reserve:0,status:'待成交',day:s.day,submittedAt:s.source==='external'?now:s.clock,submittedEvent:s.eventCounter,
    ...(strategyId?{strategyId,signalId}:{}),...(intentId?{intentId}:{}),...(expiresAt?{expiresAt}:{}),note:type==='market'?'市价保护模型，下一新行情按对手价尝试，剩余即时失效':'下一新行情满足限价时尝试；按明确事件流量部分成交'};
  order.reserve=orderReserve(order);
  if(side==='buy') {
    const equity=paperEquity(s).total,amount=cap*qty;
    if(order.reserve>Math.floor(equity*s.risk.orderBudget))throw Error('单笔含费委托超过权益20%的模型预算');
    if(order.reserve>s.cash-held.cash)throw Error('可用资金不足，已扣除全部挂单预留');
    for(const [heldCode,p] of Object.entries(s.positions))if(p.qty&&quoteProblem(s,heldCode,now))throw Error('已有持仓估值不完整，暂停新增买入');
    const symbolPending=openPaperOrders(s).filter(o=>o.code===code&&o.side==='buy').reduce((n,o)=>n+o.cap*(o.qty-o.filled),0);
    if(position.qty*q.last+symbolPending+amount>Math.floor(equity*s.risk.symbolExposure))throw Error('该股持仓与买单超过权益40%的模型上限');
    const grossPending=openPaperOrders(s).filter(o=>o.side==='buy').reduce((n,o)=>n+o.cap*(o.qty-o.filled),0);
    if(paperEquity(s).mv+grossPending+amount>Math.floor(equity*s.risk.grossExposure))throw Error('全部持仓与买单超过权益90%的模型上限');
  }
  s.orders.unshift(order);s.lastAction='已提交'+code+'模拟'+(side==='buy'?'买入':'卖出')+'，等待下一新行情；尚未成交';return order;
}
export function cancelPaperOrder(s,id,note='用户撤单') {
  const order=s.orders.find(o=>o.id===id);if(!order||!open(order))throw Error('该委托已结束或不存在');
  order.status='已撤单';order.reserve=0;order.note=note+'；已成交部分保留，剩余预留释放';s.lastAction=order.note;return order;
}
function haltPaper(s,reason) {s.halted=true;s.haltReason=reason;s.tradingEnabled=false;s.signalsEnabled=false;s.running=false;for(const o of openPaperOrders(s))cancelPaperOrder(s,o.id,'风控暂停撤销剩余委托');s.lastAction='风控暂停：'+reason;}
function expireDay(s,day) {for(const o of openPaperOrders(s)){o.status='已失效';o.reserve=0;o.note='模拟日结束，剩余委托已失效；已成交部分保留';}}
export function ingestPaperTick(s,input,{now=s.clock}={}) {
  if(s.source==='external'&&!s.metadataVerified&&!(s.executionPolicy===SNAPSHOT_POLICY&&input?.executionPolicy===SNAPSHOT_POLICY))throw Error('外部来源尚未声明完成时钟、单位与证券状态核对');
  if(!input||typeof input!=='object'||input.source!==s.sourceBinding||!s.instruments.some(i=>i.code===input.code))throw Error('行情来源绑定或股票代码不匹配');
  if(input.volumeUnit!=='share'||!integer(input.sequence,1)||!Number.isFinite(Date.parse(input.sourceTime))||!['trading','suspended'].includes(input.status)||!['continuous','auction','closed'].includes(input.phase))throw Error('行情必须提供源时钟、递增序号、股数单位、证券状态和交易阶段');
  const sourceMs=Date.parse(input.sourceTime),receiveMs=Date.parse(now),previous=s.quotes[input.code];
  if(!Number.isFinite(receiveMs)||sourceMs>receiveMs+s.risk.futureToleranceMs||receiveMs-sourceMs>s.risk.maxQuoteAgeMs)throw Error('行情过期或源时钟超前，拒绝撮合');
  if(previous&&(input.sequence<=previous.sequence||sourceMs<=Date.parse(previous.sourceTime)))throw Error('重复或乱序行情，未再次消费流量');
  if(sourceMs<Date.parse(s.clock))throw Error('全账户模拟时钟不能倒退');
  for(const key of ['last','bid','ask','lowerLimit','upperLimit'])if(!integer(input[key],1,100000000))throw Error('行情价格需使用正整数分');
  for(const key of ['bidSize','askSize','availableVolume'])if(!integer(input[key],0,100000000))throw Error('行情必须提供明确的盘口量及本事件可撮合股数');
  if(input.bid>input.ask||input.lowerLimit>input.last||input.last>input.upperLimit||input.bid<input.lowerLimit||input.ask>input.upperLimit)throw Error('行情价差或价格边界异常');
  const day=paperDay(input.sourceTime);if(day!==s.day){expireDay(s,day);s.day=day;s.dayOpeningEquity=paperEquity(s).total;}
  s.clock=new Date(sourceMs).toISOString();s.eventCounter++;
  const q={...input,sourceTime:s.clock,receivedAt:new Date(receiveMs).toISOString()};s.quotes[q.code]=q;
  for(const order of openPaperOrders(s))if(order.expiresAt&&Date.parse(order.expiresAt)<=Math.max(receiveMs,sourceMs)){order.status='已失效';order.reserve=0;order.note='策略信号有效期结束，未成交余量失效；既有成交保留';}
  if(paperEquity(s).total<=Math.floor(s.dayOpeningEquity*(1-s.risk.dailyLoss)))haltPaper(s,'当日权益回撤达到5%的模型阈值');
  let liquidity=q.availableVolume,buyLiquidity=q.askSize,sellLiquidity=q.bidSize;
  if(!s.halted&&s.tradingEnabled&&q.status==='trading'&&q.phase==='continuous')for(const order of [...s.orders].reverse().filter(o=>open(o)&&o.code===q.code&&o.submittedEvent<s.eventCounter&&Date.parse(q.sourceTime)>Date.parse(o.submittedAt)&&(!s.executionPolicy||Date.parse(q.volumeIntervalStart)>=Date.parse(o.submittedAt)))) {
    if(s.trades.length>=s.risk.maxTrades){haltPaper(s,'成交记录达到上限，请导出并新建账户');break;}
    const px=order.side==='buy'?q.ask:q.bid,crosses=order.side==='buy'?px<=order.cap:px>=order.cap;
    let qty=crosses?Math.min(order.qty-order.filled,liquidity,order.side==='buy'?buyLiquidity:sellLiquidity):0;
    const remaining=order.qty-order.filled;qty=remaining<100&&qty===remaining?remaining:Math.floor(qty/100)*100;
    if(qty>0) {
      const position=s.positions[order.code],amount=px*qty,totalFees=replayFee(order.side,order.notional+amount),delta=Object.fromEntries(Object.keys(totalFees).map(key=>[key,totalFees[key]-order.fees[key]]));
      if(order.side==='buy'){s.cash-=amount+delta.total;position.qty+=qty;position.cost+=amount+delta.total;position.lots.push({day:s.day,qty});}
      else {
        const eligible=position.lots.filter(l=>l.day<s.day).reduce((n,l)=>n+l.qty,0);if(eligible<qty)throw Error('撮合时T+1校验失败');
        s.cash+=amount-delta.total;position.cost=Math.round(position.cost*(position.qty-qty)/position.qty);position.qty-=qty;
        let left=qty;for(const lot of position.lots){if(lot.day>=s.day)continue;const take=Math.min(left,lot.qty);lot.qty-=take;left-=take;}position.lots=position.lots.filter(l=>l.qty>0);
      }
      order.filled+=qty;order.notional+=amount;order.fees=totalFees;order.status=order.filled===order.qty?'已成交':'部分成交';order.reserve=orderReserve(order);order.note='按新行情对手价、明确事件流量模拟成交；不还原真实排队';
      const trade={id:randomUUID(),orderId:order.id,code:order.code,side:order.side,qty,price:px,amount,fees:delta,date:s.day,sourceTime:q.sourceTime,receivedAt:q.receivedAt,sequence:q.sequence,source:q.source,...(s.executionPolicy?{executionPolicy:s.executionPolicy,quoteSource:q.quoteSource,quoteMode:q.quoteMode,crossCheckProvider:q.crossCheckProvider,liquidityModel:q.modelNote,volumeIntervalStart:q.volumeIntervalStart,eventEvidence:{cumulativeVolume:q.cumulativeVolume,deltaVolume:q.deltaVolume,availableVolume:q.availableVolume,bidSize:q.bidSize,askSize:q.askSize,participationRate:q.participationRate,securityStatusQuality:q.securityStatusQuality,priceLimitsQuality:q.priceLimitsQuality}}:{}),...(order.strategyId?{strategyId:order.strategyId,signalId:order.signalId}:{}),...(order.intentId?{intentId:order.intentId}:{})};
      s.trades.push(trade);s.flows.push({tradeId:trade.id,date:s.day,amount:order.side==='buy'?-(amount+delta.total):amount-delta.total,balance:s.cash});
      liquidity-=qty;if(order.side==='buy')buyLiquidity-=qty;else sellLiquidity-=qty;
    }
    if(open(order)&&order.tif==='IOC'){order.status='已失效';order.reserve=0;order.note='IOC首次新行情处理后剩余失效；已成交部分保留';}
  }
  if(q.phase==='closed')expireDay(s,s.day);
  if(paperEquity(s).total<=Math.floor(s.dayOpeningEquity*(1-s.risk.dailyLoss)))haltPaper(s,'当日权益回撤达到5%的模型阈值');
  const eq=paperEquity(s);s.equityHistory.push({time:s.clock,total:eq.total,cash:s.cash,mv:eq.mv});if(s.equityHistory.length>5000)s.equityHistory.shift();
  s.lastAction=s.halted?s.lastAction:'已处理'+q.code+'新行情，序号'+q.sequence;return q;
}
export function virtualPaperStep(s,{nextDay=false}={}) {
  if(s.source!=='virtual')throw Error('外部来源不能生成虚拟行情');
  const time=new Date(Date.parse(s.clock)+(nextDay?86400000:30000));if(nextDay){time.setUTCHours(1,30,0,0);expireDay(s,paperDay(time));}
  const minute=time.getUTCHours()*60+time.getUTCMinutes();
  if(!nextDay&&minute>=210&&minute<300)time.setUTCHours(5,0,0,0);
  const previousTime=new Date(s.clock);if(!nextDay&&previousTime.getUTCHours()*60+previousTime.getUTCMinutes()>=420)throw Error('本虚拟日已结束，请切换下一虚拟日');
  if(!nextDay&&minute>=420)time.setUTCHours(7,0,0,0);
  const phase=time.getUTCHours()*60+time.getUTCMinutes()>=420?'closed':'continuous';
  s.virtualStep++;
  for(const [i,instrument] of s.instruments.entries()) {
    const prior=s.quotes[instrument.code],base=1000+i*1000,offset=Math.round(Math.sin(s.virtualStep/4+i)*base*.012),last=base+offset;
    ingestPaperTick(s,{source:s.sourceBinding,code:instrument.code,sequence:prior.sequence+1,sourceTime:time.toISOString(),last,bid:last-1,ask:last+1,bidSize:100+(s.virtualStep%3)*100,askSize:100+(s.virtualStep%4)*100,availableVolume:100+(s.virtualStep%2)*100,lowerLimit:Math.round(base*.9),upperLimit:Math.round(base*1.1),status:'trading',phase,volumeUnit:'share'},{now:time.toISOString()});
  }
  if(phase==='closed'){s.running=false;s.tradingEnabled=false;s.signalsEnabled=false;s.lastAction='虚拟日已收盘，余单失效；请切换下一虚拟日后手动开启撮合';}return s;
}
export function auditPaperExecution(s) {
  const errors=[],check=(ok,msg)=>{if(!ok)errors.push(msg);};
  try {
    check(s.schema==='paper.execution.v1'&&['virtual','external'].includes(s.source),'账户类型无效');check(integer(s.cash)&&integer(s.initialCash,1)&&integer(s.dayOpeningEquity,1),'现金或日初权益无效');
    check(s.policyHash===paperHash(policy(s)),'账户初始参数或风控配置校验失败');
    check(new Set(s.orders.map(o=>o.id)).size===s.orders.length&&new Set(s.trades.map(t=>t.id)).size===s.trades.length,'委托或成交编号重复');
    check(Object.keys(s.positions).sort().join(',')===s.instruments.map(i=>i.code).sort().join(','),'持仓股票池不一致');
    for(const [code,q] of Object.entries(s.quotes)){check(s.instruments.some(i=>i.code===code)&&q.source===s.sourceBinding&&q.code===code,'行情股票池或来源不一致');check(['last','bid','ask','lowerLimit','upperLimit'].every(k=>integer(q[k],1))&&q.bid<=q.ask&&q.lowerLimit<=q.last&&q.last<=q.upperLimit&&q.bid>=q.lowerLimit&&q.ask<=q.upperLimit,'已存行情价格异常');check(integer(q.sequence)&&Number.isFinite(Date.parse(q.sourceTime))&&Date.parse(q.sourceTime)<=Date.parse(s.clock),'已存行情时钟异常');}
    let cash=s.initialCash;const positions=Object.fromEntries(s.instruments.map(i=>[i.code,{qty:0,cost:0,lots:[]} ]));
    // Reconstruct retired symbols too. They must really net to zero in the original fills.
    const retired=s.accountSetup?.dynamic?s.accountSetup.retired:{};
    if(s.accountSetup?.dynamic){
      check(s.source==='external'&&s.executionPolicy===SNAPSHOT_POLICY&&['strategy','ai'].includes(s.accountSetup.namespace),'动态账户类型无效');
      const changes=s.requests.filter(r=>r.action==='sync-universe');
      let prior=null;
      for(const r of changes){
        const {checksum,...payload}=r;
        check(checksum===paperHash(payload)&&(!prior||prior.policyHash===r.previousPolicyHash),'动态股票池变更回执校验失败');
        prior=r;
      }
      check(prior?prior.policyHash===s.policyHash&&prior.identityHash===s.accountSetup.signalIdentityHash:!s.instruments.length&&!s.accountSetup.signalId,'动态股票池缺少对应变更回执');
      for(const [code,last] of Object.entries(retired)){
        check(/^(00|30|60)\d{4}$/.test(code)&&integer(last.sequence)&&(!last.sequence||Date.parse(last.sourceTime)<=Date.parse(s.clock)),'移出股票最后行情记录异常');
        positions[code]={qty:0,cost:0,lots:[]};
      }
      check(openPaperOrders(s).every(o=>Object.hasOwn(s.positions,o.code)),'未结委托股票不能移出行情池');
    }
    check(s.flows.length===s.trades.length,'成交流水数量不一致');
    for(const [index,t] of s.trades.entries()) {
      const o=s.orders.find(o=>o.id===t.orderId),p=positions[t.code],f=s.flows[index];check(!!o&&o.code===t.code&&o.side===t.side,'成交委托关联无效');check(t.amount===t.price*t.qty&&integer(t.qty,1),'成交金额无效');
      check(t.fees.total===t.fees.commission+t.fees.transfer+t.fees.stamp,'成交费用分项不一致');
      check(Object.values(t.fees).every(v=>integer(v))&&integer(t.price,1)&&integer(t.amount,1),'成交费用或价格单位无效');check(t.source===s.sourceBinding&&t.date===paperDay(t.sourceTime)&&Date.parse(t.sourceTime)>=Date.parse(o.submittedAt)&&(t.side==='buy'?t.price<=o.cap:t.price>=o.cap),'成交来源、时钟或价格保护无效');
      if(s.executionPolicy)check(t.executionPolicy===s.executionPolicy&&Date.parse(t.volumeIntervalStart)>=Date.parse(o.submittedAt)&&integer(t.eventEvidence?.deltaVolume)&&t.eventEvidence.availableVolume===Math.floor(t.eventEvidence.deltaVolume*.01/100)*100,'报价模型容量证据或订单后时间区间无效');
      const delta=t.side==='buy'?-(t.amount+t.fees.total):t.amount-t.fees.total;cash+=delta;check(f?.tradeId===t.id&&f.amount===delta&&f.balance===cash&&cash>=0,'资金流水不一致或负现金');
      if(t.side==='buy'){p.qty+=t.qty;p.cost+=t.amount+t.fees.total;p.lots.push({day:t.date,qty:t.qty});}
      else {check(p.qty>=t.qty,'卖出超过持仓');p.cost=Math.round(p.cost*(p.qty-t.qty)/p.qty);p.qty-=t.qty;let left=t.qty;for(const lot of p.lots){const take=Math.min(left,lot.qty);if(take)check(lot.day<t.date,'T+1违规');lot.qty-=take;left-=take;}p.lots=p.lots.filter(l=>l.qty>0);}
    }
    check(cash===s.cash,'现金与流水不一致');
    for(const [code,p] of Object.entries(positions)){
      if(!Object.hasOwn(s.positions,code)&&Object.hasOwn(retired,code))check(!p.qty&&!p.cost&&!p.lots.length,code+'仍有持仓，不能移出行情池');
      else check(JSON.stringify(p)===JSON.stringify(s.positions[code]),code+'持仓成本或批次不一致');
    }
    if(s.executionPolicy){const groups=new Map();for(const t of s.trades){const key=t.code+'|'+t.sequence+'|'+t.sourceTime,g=groups.get(key)||{qty:0,buy:0,sell:0,evidence:t.eventEvidence};g.qty+=t.qty;g[t.side]+=t.qty;groups.set(key,g);}for(const g of groups.values())check(g.qty<=g.evidence.availableVolume&&g.buy<=g.evidence.askSize&&g.sell<=g.evidence.bidSize,'报价模型同一事件容量被重复消费');}
    for(const o of s.orders) {
      const trades=s.trades.filter(t=>t.orderId===o.id);check(o.filled===trades.reduce((n,t)=>n+t.qty,0)&&o.notional===trades.reduce((n,t)=>n+t.amount,0),'委托累计成交不一致');
      const expectedFees=o.filled?replayFee(o.side,o.notional):zeroFees();for(const k of Object.keys(expectedFees))check(o.fees[k]===expectedFees[k]&&o.fees[k]===trades.reduce((n,t)=>n+t.fees[k],0),'费用分项未按整笔累计');
      check(o.fees.total===trades.reduce((n,t)=>n+t.fees.total,0)&&o.fees.total===(o.filled?replayFee(o.side,o.notional).total:0),'费用未按整笔委托累计');check(o.reserve===orderReserve(o),'剩余预留金额错误');
      check(integer(o.filled)&&o.filled<=o.qty&&['待成交','部分成交','已成交','已撤单','已失效'].includes(o.status),'委托状态无效');check(o.status!=='已成交'||o.filled===o.qty,'已成交委托未满额');check(o.status!=='部分成交'||o.filled>0&&o.filled<o.qty,'部分成交数量无效');check(o.status!=='待成交'||o.filled===0,'待成交委托存在成交数量');check(!o.archived||!open(o),'隐藏委托仍可成交');
    }
    const held=paperReservation(s);check(held.cash<=s.cash,'资金重复预留');for(const [code,qty] of Object.entries(held.shares))check(qty<=s.positions[code].lots.filter(l=>l.day<s.day).reduce((n,l)=>n+l.qty,0),'股票重复预留');
    check(new Set(s.requests.map(r=>r.id)).size===s.requests.length,'请求去重记录重复');
    if(s.strategyReceipts){
      check(Array.isArray(s.strategyReceipts)&&s.strategyReceipts.length<=s.risk.maxRequests,'策略批次回执数量无效');
      check(new Set(s.strategyReceipts.map(r=>r.strategyId+'|'+r.signalId)).size===s.strategyReceipts.length,'策略批次回执重复');
      for(const receipt of s.strategyReceipts){const {checksum,...payload}=receipt;check(checksum===paperHash(payload),'策略批次回执SHA异常');check(s.requests.some(r=>r.id===receipt.requestId&&r.action==='strategy-batch'&&r.revision===receipt.revision),'策略回执缺少账户请求');check(Array.isArray(receipt.orderIds)&&receipt.orderIds.every(id=>s.orders.some(o=>o.id===id&&o.strategyId===receipt.strategyId&&o.signalId===receipt.signalId)),'策略回执委托关联无效');}
    }
    for(const order of s.orders)if(order.expiresAt){check(!!order.strategyId&&Number.isFinite(Date.parse(order.expiresAt))&&Date.parse(order.expiresAt)>Date.parse(order.submittedAt),'策略委托有效期异常');check(s.trades.filter(t=>t.orderId===order.id).every(t=>Math.max(Date.parse(t.receivedAt),Date.parse(t.sourceTime))<Date.parse(order.expiresAt)),'策略成交超过信号有效期');}
  }catch{errors.push('账户结构异常，无法核对');}
  return {ok:errors.length===0,errors:[...new Set(errors)]};
}
export function executePaperAction(state,body,{now=new Date().toISOString()}={}) {
  const hash=paperHash(body),previous=state.requests.find(r=>r.id===body.request_id);
  if(!/^[A-Za-z0-9._:-]{1,120}$/.test(body.request_id||''))throw Error('请提供稳定的请求编号');
  if(body.account_id!==state.id)throw Error('当前账户已切换');
  if(previous){if(previous.hash!==hash)throw Error('请求编号已用于不同内容');return {state,duplicate:true};}
  if(body.expected_revision!==state.revision)throw Error('账户版本已变化，请刷新；本次未执行');
  const before=auditPaperExecution(state);if(!before.ok)throw Error('账本核对失败：'+before.errors.join('；'));
  if(state.requests.length>=state.risk.maxRequests&&!['snapshot-batch','cancel','archive','kill','manual-takeover','pause','pause-trading','market-close'].includes(body.action))throw Error('请求记录已达上限，请导出并新建账户；仍可暂停或撤单');
  const s=clone(state),clock=s.source==='virtual'?s.clock:now;
  if(body.action==='order')paperOrder(s,body,clock);
  else if(body.action==='signal') {
    if(!s.signalsEnabled)throw Error('策略信号接收未开启');
    if(typeof body.strategy_id!=='string'||typeof body.signal_id!=='string'||!/^[A-Za-z0-9._:-]{1,96}$/.test(body.strategy_id)||!/^[A-Za-z0-9._:-]{1,96}$/.test(body.signal_id)||body.source_binding!==s.sourceBinding)throw Error('策略、信号或行情绑定无效');
    if(s.signals.some(i=>i.strategyId===body.strategy_id&&i.signalId===body.signal_id&&i.code===body.code))throw Error('该股票信号已消费，不能换请求编号重复执行');
    const signalTime=body.signal_time??(s.source==='virtual'?clock:null),signalSequence=body.quote_sequence??(s.source==='virtual'?s.quotes[body.code]?.sequence:null),age=Date.parse(clock)-Date.parse(signalTime);
    if(!Number.isFinite(age)||age>s.risk.maxQuoteAgeMs||age< -s.risk.futureToleranceMs||signalSequence!==s.quotes[body.code]?.sequence)throw Error('策略信号时间过期、源时钟异常或引用行情序号不一致');
    const o=paperOrder(s,{...body,strategyId:body.strategy_id,signalId:body.signal_id,intentId:body.intent_id,expiresAt:body.expires_at??null},clock);o.signalTime=signalTime;o.signalSequence=signalSequence;s.signals.push({strategyId:body.strategy_id,signalId:body.signal_id,signalTime,signalSequence,code:body.code,orderId:o.id,...(body.intent_id?{intentId:body.intent_id}:{})});
  }
  else if(body.action==='cancel')cancelPaperOrder(s,body.order_id);
  else if(body.action==='amend') {
    const old=s.orders.find(o=>o.id===body.order_id);if(!old||old.strategyId||!open(old))throw Error('仅可修改手工未完成委托；已成交部分不能修改');
    cancelPaperOrder(s,old.id,'改单撤旧单');const o=paperOrder(s,{code:old.code,side:old.side,type:old.type,price:body.price,qty:body.qty,tif:old.tif},clock);old.replacementOrderId=o.id;o.replacesOrderId=old.id;s.lastAction='改单成功；新数量仅指剩余新委托，原成交保留';
  }
  else if(['archive','restore-order'].includes(body.action)) {
    const o=s.orders.find(o=>o.id===body.order_id);if(!o)throw Error('委托不存在');
    if(body.action==='archive'){if(o.archived)throw Error('记录已隐藏');if(open(o))cancelPaperOrder(s,o.id,'删除挂单');o.archived=true;}
    else {if(!o.archived)throw Error('记录未隐藏');o.archived=false;}s.lastAction='仅调整委托记录显示；不会撤销既有成交或重新挂单';
  }
  else if(body.action==='kill')haltPaper(s,'用户紧急暂停');
  else if(body.action==='manual-takeover'){s.signalsEnabled=false;s.running=false;for(const order of openPaperOrders(s).filter(order=>order.strategyId))cancelPaperOrder(s,order.id,'人工接管撤销策略余单');s.lastAction='已人工接管：策略信号与虚拟推进暂停，策略余单撤销；手工委托与既有成交保留';}
  else if(body.action==='resume-trading') {if(paperEquity(s).total<=Math.floor(s.dayOpeningEquity*(1-s.risk.dailyLoss)))throw Error('当日亏损阈值仍触发，不能恢复');if(!Object.keys(s.quotes).some(c=>!quoteProblem(s,c,clock)))throw Error('尚无有效行情，不能开启新委托');s.halted=false;s.haltReason=null;s.tradingEnabled=true;s.lastAction='新委托接收已开启';}
  else if(body.action==='pause-trading'){s.tradingEnabled=false;s.running=false;s.lastAction='已暂停新委托与撮合，已有预留保留；可撤单或紧急暂停';}
  else if(body.action==='market-close'){expireDay(s,s.day);s.tradingEnabled=false;s.signalsEnabled=false;s.running=false;s.lastAction='实际行情会话结束；余单失效，撮合与信号接收暂停，持仓保留';}
  else if(body.action==='signals') {if(typeof body.enabled!=='boolean')throw Error('请明确开启或关闭信号接收');if(body.enabled&&(!s.tradingEnabled||s.halted))throw Error('请先恢复模拟委托接收');s.signalsEnabled=body.enabled;if(!body.enabled)for(const o of openPaperOrders(s).filter(o=>o.strategyId))cancelPaperOrder(s,o.id,'关闭策略信号接收');s.lastAction=body.enabled?'策略信号接收已开启；不运行策略源码':'策略信号接收已关闭，其未完成委托已撤销';}
  else if(body.action==='bind-source') {
    if(s.source!=='external'||s.executionPolicy||s.orders.length||s.trades.length||Object.keys(s.quotes).length||body.metadata_verified!==true||!/^external\.[A-Za-z0-9._-]{1,70}$/.test(body.binding||''))throw Error('仅空的严格外部账户可绑定已核对时钟/股数/证券状态的来源标识');
    s.sourceBinding=body.binding;s.metadataVerified=true;s.policyHash=paperHash({source:s.source,sourceBinding:s.sourceBinding,metadataVerified:s.metadataVerified,initialCash:s.initialCash,instruments:s.instruments,risk:s.risk});s.lastAction='已记录操作者声明的行情来源与单位核对；仍需有效行情才能开启委托';
  }
  else if(body.action==='tick')ingestPaperTick(s,body.tick,{now:clock});
  else if(body.action==='snapshot-batch') {const batch=normalizeSnapshotBatch(s,body.batch,{provider:body.provider,calendar:body.calendar,now:clock,quoteMode:body.quoteMode});for(const tick of batch.ticks)ingestPaperTick(s,tick,{now:clock});s.lastSnapshot={quoteMode:body.quoteMode||'dual',accepted:batch.ticks.length,acceptedCodes:batch.ticks.map(t=>t.code),rejected:batch.rejected,phase:batch.phase,at:now};s.lastAction='真实报价更新'+batch.ticks.length+'只，跳过'+batch.rejected.length+'只；成交仅为报价增量模型估计';}
  else if(body.action==='step')virtualPaperStep(s);
  else if(body.action==='next-day')virtualPaperStep(s,{nextDay:true});
  else if(body.action==='run'){if(s.source!=='virtual'||s.halted)throw Error('仅未触发风控的虚拟账户可自动推进');s.running=true;s.lastAction='虚拟行情自动推进已开启；关闭页面仍可执行';}
  else if(body.action==='pause'){s.running=false;s.lastAction='自动行情推进已暂停';}
  else throw Error('不支持的模拟操作');
  s.revision++;s.updatedAt=now;if(body.action!=='snapshot-batch')s.requests.push({id:body.request_id,hash,action:body.action,revision:s.revision});s.events.push({at:now,time:s.clock,action:body.action,message:s.lastAction});if(s.events.length>200)s.events.shift();
  const audit=auditPaperExecution(s);if(!audit.ok)throw Error('操作未保存，账本核对失败：'+audit.errors.join('；'));return {state:s,duplicate:false};
}
export function paperExecutionView(s,{now=new Date().toISOString()}={}) {
  if(!s)return {available:false,brokerExecutionAllowed:false};
  const held=paperReservation(s),equity=paperEquity(s),clock=s.source==='virtual'?s.clock:now;
  const positions=Object.entries(s.positions).map(([code,p])=>({code,name:s.instruments.find(i=>i.code===code).name,qty:p.qty,cost:p.qty?p.cost/p.qty/100:0,sellable:Math.max(0,p.lots.filter(l=>l.day<s.day).reduce((n,l)=>n+l.qty,0)-(held.shares[code]||0)),reservedShares:held.shares[code]||0,marketValue:p.qty*(s.quotes[code]?.last||0)/100,unrealized:(p.qty*(s.quotes[code]?.last||0)-p.cost)/100}));
  return {available:true,id:s.id,accountName:s.accountName||null,accountSetup:s.accountSetup?{...(s.accountSetup.dynamic?{dynamic:true,signalIdentityHash:s.accountSetup.signalIdentityHash,signalDate:s.accountSetup.signalDate,expiresAt:s.accountSetup.expiresAt}:{}),sourceKind:s.accountSetup.sourceKind,sourceHash:s.accountSetup.sourceHash,screenId:s.accountSetup.screenId||null,priceBasis:s.accountSetup.priceBasis||null,selectionDate:s.accountSetup.selectionDate||null,strategyId:s.accountSetup.strategyId,strategyVersion:s.accountSetup.strategyVersion,signalId:s.accountSetup.signalId,action:s.accountSetup.action,targets:s.accountSetup.targets,originalTargets:s.accountSetup.originalTargets,allocationScale:s.accountSetup.allocationScale??1,mapping:s.accountSetup.mapping}:null,revision:s.revision,strategyReceiptCount:s.strategyReceipts?.length||0,source:s.source,sourceBinding:s.sourceBinding,executionPolicy:s.executionPolicy||null,lastSnapshot:s.lastSnapshot||null,clock:s.clock,day:s.day,running:s.running,tradingEnabled:s.tradingEnabled,signalsEnabled:s.signalsEnabled,halted:s.halted,haltReason:s.haltReason,brokerExecutionAllowed:false,
    cash:s.cash/100,availableCash:(s.cash-held.cash)/100,reservedCash:held.cash/100,initialCash:s.initialCash/100,total:equity.total/100,mv:equity.mv/100,pnl:equity.pnl/100,dayPnl:(equity.total-s.dayOpeningEquity)/100,unrealized:positions.reduce((n,p)=>n+p.unrealized,0),realized:(s.cash+Object.values(s.positions).reduce((n,p)=>n+p.cost,0)-s.initialCash)/100,positions,metadataVerified:s.metadataVerified,lastRequestId:s.requests.at(-1)?.id||null,
    quotes:s.instruments.map(i=>{const q=s.quotes[i.code];return {code:i.code,name:q?.name||i.name,problem:quoteProblem(s,i.code,clock),...(q?{last:q.last/100,bid:q.bid/100,ask:q.ask/100,lowerLimit:q.lowerLimit/100,upperLimit:q.upperLimit/100,sourceTime:q.sourceTime,receivedAt:q.receivedAt,sequence:q.sequence,status:q.status,phase:q.phase,availableVolume:q.availableVolume,cumulativeVolume:q.cumulativeVolume,deltaVolume:q.deltaVolume,baselineReset:q.baselineReset,quoteSource:q.quoteSource,quoteMode:q.quoteMode,crossCheckProvider:q.crossCheckProvider,securityStatusQuality:q.securityStatusQuality,modelNote:q.modelNote}:{} )};}),
    orders:s.orders.map(o=>({...o,price:o.price?o.price/100:null,cap:o.cap/100,notional:o.notional/100,reserve:o.reserve/100,fees:Object.fromEntries(Object.entries(o.fees).map(([k,v])=>[k,v/100]))})),trades:s.trades.map(t=>({...t,price:t.price/100,amount:t.amount/100,fees:Object.fromEntries(Object.entries(t.fees).map(([k,v])=>[k,v/100]))})),flows:s.flows.map(f=>({...f,amount:f.amount/100,balance:f.balance/100})),
    events:s.events,equityHistory:s.equityHistory.map(p=>({...p,total:p.total/100,cash:p.cash/100,mv:p.mv/100})),risk:s.risk,integrity:auditPaperExecution(s),lastAction:s.lastAction,
    model:s.executionPolicy?'真实报价的纸面估算模型：'+(s.lastSnapshot?.quoteMode==='tencent-only'?'腾讯单源，未做跨源核验':'双源校验')+'、同日累计成交量增量1%参与率、下一新行情对手价、盘口量限制；证券状态为推断，不是逐笔成交或真实排队证明。':'本地连续纸面撮合：新事件、对手价、明确股数流量、部分成交、DAY/IOC、累计费用、T+1；未还原真实盘口排队、完整交易日历、集合竞价和企业行动。虚拟行情绝非真实股票价格。'};
}
