import {createHash} from 'node:crypto';
import {calculateBacktestMetrics} from './metrics.mjs';
import {FEE_RULES} from './short-data.mjs';
import {CorporateActionLedger,CORPORATE_ACTION_VERSION} from './corporate-actions.mjs';

export const ACCOUNT_ENGINE_VERSION='2.1.0';
const fen=value=>Math.round(value*100+1e-7);
const yuan=value=>value/100;
export function boardRule(symbol){
  const code=symbol.split('.').at(-1);
  if(/^(?:[48]\d{5}|92\d{4})$/.test(code))return {id:'BSE',minimum:100,step:1,limit:.3,maxOrder:1000000};
  if(/^68[89]\d{3}$/.test(code))return {id:'STAR',minimum:200,step:1,limit:.2,maxOrder:50000};
  if(/^30\d{4}$/.test(code))return {id:'CHINEXT',minimum:100,step:100,limit:.2,maxOrder:150000};
  if(/^(?:00|60)\d{4}$/.test(code))return {id:'MAIN',minimum:100,step:100,limit:.1,maxOrder:1000000};
  throw Error('尚未验收的交易板块：'+symbol);
}
export function tradeQuantity(symbol,value,side='buy',held=0){
  const rule=boardRule(symbol),qty=Math.floor(Math.max(0,value)/rule.step)*rule.step;
  if(side==='sell'&&held>0&&value>=held)return held;
  if(side==='sell'&&held<rule.minimum&&qty>=held)return held;
  return qty>=rule.minimum?qty:0;
}
const invariant=(ok,message)=>{if(!ok)throw Error('账户核验失败：'+message);};
export function feeFor(side,priceCents,quantity,rules=FEE_RULES){
  const gross=priceCents*quantity;
  const commission=Math.max(fen(rules.minimumCommission),Math.round(gross*rules.commissionRate));
  const stampDuty=side==='sell'?Math.round(gross*rules.stampDutySellRate):0;
  const transferFee=Math.round(gross*rules.transferRate);
  return {gross,commission,stampDuty,transferFee,total:commission+stampDuty+transferFee};
}
export function* accountSteps({snapshot,data,config,strategy:STRATEGY,portfolio,rules=FEE_RULES,executionRule,identity={},signalMode='first_close',onProgress=()=>{},onDay=null,resumeState=null,stopAfterDate=null}){
  const runId=identity.runId||'standalone',symbols=STRATEGY.symbols;
  const state=resumeState?structuredClone(resumeState):null;
  const identityHash=createHash('sha256').update(JSON.stringify({runId,snapshotId:identity.snapshotId,strategyId:STRATEGY.id,config,portfolio,signalMode,dates:data.dates,symbols,rules:typeof rules==='function'?'effective_date':rules})).digest('hex');
  if(state)invariant(state.schema==='account-checkpoint.v1'&&state.engineVersion===ACCOUNT_ENGINE_VERSION&&state.identityHash===identityHash&&Number.isSafeInteger(state.nextIndex)&&state.nextIndex>0&&state.nextIndex<data.dates.length&&state.daily?.length===state.nextIndex&&state.daily.at(-1)?.date===data.dates[state.nextIndex-1],'续跑状态身份或交易日位置不一致');
  if(stopAfterDate!==null)invariant(data.dates[state?.nextIndex||0]===stopAfterDate,'逐日执行只允许处理紧接当前检查点的一个交易日');
  const initialCash=fen(config.initialCash);let cash=state?.cash??initialCash,orderSeq=state?.orderSeq??0,eventSeq=state?.eventSeq??0,fillSeq=state?.fillSeq??0,cycleSeq=state?.cycleSeq??0,realizedTotal=state?.realizedTotal??0;
  const positions=state?.positions||Object.fromEntries(symbols.map(code=>[code,{code,lots:[],cycle:null}]));
  const orders=state?.orders||[],fills=state?.fills||[],events=state?.events||[],signals=state?.signals||[],daily=state?.daily||[],closedPositions=state?.closedPositions||[];
  const priceDates=state?.priceDates||Object.fromEntries(symbols.map(code=>[code,data.bars[code][data.baseDate]?.tradestatus==='1'?data.baseDate:null]));
  const fees=state?.fees||{commission:0,stampDuty:0,transferFee:0,slippageImpact:0};
  const log=(date,type,message,extra={})=>events.push({...extra,id:++eventSeq,date,type,message});
  const quantity=code=>positions[code].lots.reduce((n,l)=>n+l.quantity,0);
  const available=(lot,day)=>lot.date<day&&(!lot.availableDate||lot.availableDate<=day);
  const legacySchedule=Object.fromEntries(Object.entries(data.corporateEvents||{}).map(([day,rows])=>[day,rows.map((a,i)=>({phase:'unsupported',action:{...a,id:a.id||`${day}:${a.code}:${i}`,unsupportedReason:a.reason||'旧格式事件缺少权益明细'}}))]));
  const corporate=new CorporateActionLedger({schedule:data.corporateSchedule||legacySchedule,positions,settings:config.corporateActions,log,
    valuationPrice:(code,day)=>data.bars[code][day]?.close,
    cancelOrders:(code,day)=>{for(const order of orders.filter(o=>o.code===code&&['submitted','partial'].includes(o.status))){order.status='cancelled';order.cancelledAt=day;order.reason='送转除权，取消按原股数生成的剩余委托，等待新信号';log(day,'cancel',order.reason,{orderId:order.id,code});}}});
  if(state)corporate.restore(state.corporate);
  const checkpoint=nextIndex=>({schema:'account-checkpoint.v1',engineVersion:ACCOUNT_ENGINE_VERSION,identityHash,nextIndex,cash,orderSeq,eventSeq,fillSeq,cycleSeq,realizedTotal,positions,orders,fills,events,signals,daily,closedPositions,priceDates,fees,corporate:corporate.checkpoint()});
  const frame=()=>structuredClone({date:daily.at(-1).date,account:daily.at(-1),orders,fills,signals,events,corporateActionLedger:corporate.entries});
  const valueAt=day=>symbols.reduce((n,c)=>{const held=quantity(c);if(!held)return n;invariant(data.bars[c][day],`${c} ${day}持仓缺少估值行情，退市或数据缺口须单独处理`);return n+held*fen(data.bars[c][day].close);},0);
  const pending=()=>orders.filter(o=>['submitted','partial'].includes(o.status));
  function orderGateway(day){
    const reject=(code,message,security)=>{log(day,'order_rejected',message,{code,security});return {order_id:null,status:'rejected',code,message};};
    const receipt=rows=>({order_id:rows[0]?.id||null,order_ids:rows.map(row=>row.id),status:rows[0]?.status||'no_order'});
    const cancel=id=>{const order=orders.find(row=>row.id===id);if(!order)return reject('ORDER_NOT_FOUND','未找到本次运行的委托');if(!['submitted','partial'].includes(order.status))return {order_id:id,status:order.status,cancelled:false};order.status='cancelled';order.cancelledAt=day;order.reason='策略请求撤单';log(day,'cancel',order.reason,{orderId:id,code:order.code});return {order_id:id,status:'cancelled',cancelled:true};};
    return {
      portfolio(){return {cash:yuan(cash),available_cash:yuan(cash),total_value:yuan(cash+valueAt(day)+corporate.receivable),dividends_receivable:yuan(corporate.receivable),positions:Object.fromEntries(symbols.filter(code=>quantity(code)).map(code=>[code,{quantity:quantity(code),total_amount:quantity(code),sellable:positions[code].lots.filter(lot=>available(lot,day)).reduce((n,lot)=>n+lot.quantity,0),price:data.bars[code][day].close,market_value:yuan(quantity(code)*fen(data.bars[code][day].close))}]))};},
      orders:()=>structuredClone(orders),trades:()=>structuredClone(fills),cancel,
      log:(level,message,fields={})=>log(day,'strategy_log',message,{runId,strategyId:STRATEGY.id,receivedAt:new Date().toISOString(),level,fields,simulatedAt:day+'T18:30:00+08:00'}),
      submit({code,type,value}){
        if(!symbols.includes(code))return reject('SECURITY_UNAVAILABLE','证券不在本次数据主表中',code);
        if(typeof value!=='number'||!Number.isFinite(value))return reject('ORDER_VALUE_INVALID','委托参数必须为有限数值',code);
        const price=data.bars[code][day]?.close;if(!(price>0))return reject('FIELD_UNAVAILABLE','当前决策时点缺少可用估价',code);
        const isTarget=['target_amount','target_value'].includes(type),isValue=['value','target_value'].includes(type);
        if(!['amount','target_amount','value','target_value'].includes(type))return reject('ORDER_TYPE_UNSUPPORTED','未知委托类型',code);
        if(isTarget&&value<0)return reject('SHORT_SELLING_UNSUPPORTED','当前账户不支持负目标持仓',code);
        const queued=pending().filter(row=>row.code===code),projected=quantity(code)+queued.reduce((n,row)=>n+(row.side==='buy'?1:-1)*row.remaining,0);
        let desired=isValue?(Math.sign(value)*Math.floor(Math.abs(value)/price)):value;
        if(!isValue&&!Number.isInteger(desired))return reject('ORDER_QUANTITY_INVALID','委托股数必须为整数',code);
        if(isTarget&&desired>0){const rounded=tradeQuantity(code,desired,'buy');if(!rounded)return reject('ORDER_QUANTITY_INVALID','非零目标不足本板块最小交易单位，请显式用0请求清仓',code);desired=rounded;}
        if(!isTarget){
          if(desired<0&&-desired>projected)return reject('SHORT_SELLING_UNSUPPORTED','卖出请求超过持仓及有效委托数量',code);
          const amount=tradeQuantity(code,Math.abs(desired),desired<0?'sell':'buy',Math.max(0,projected));
          if(desired&&!amount)return reject('ORDER_QUANTITY_INVALID','委托数量不满足本板块交易单位',code);
          desired=projected+Math.sign(desired)*amount;
        }
        if(desired<0)return reject('SHORT_SELLING_UNSUPPORTED','卖出请求超过持仓及有效委托数量',code);
        if(isTarget&&desired===projected)return receipt(queued);
        const delta=isTarget?desired-quantity(code):desired-projected;
        if(delta>0){
          const equity=yuan(cash+valueAt(day)+corporate.receivable);
          if(desired*price>equity*portfolio.maxSingleWeight+0.01)return reject('ORDER_RISK_LIMIT','目标持仓超过本次显式单股仓位上限',code);
        }
        if(isTarget)for(const row of queued)cancel(row.id);
        if(!delta)return receipt([]);
        const side=delta>0?'buy':'sell';let remaining=tradeQuantity(code,Math.abs(delta),side,quantity(code));
        if(!remaining)return reject('ORDER_QUANTITY_INVALID','委托差额不满足本板块交易单位',code);
        const signalId=`signal-${signals.length+1}`,created=[];
        signals.push({id:signalId,date:day,availableAt:day+'T18:30:00+08:00',selectedCodes:[code],scores:[],targetWeight:null,source:'python_order',intent:{type,value}});
        log(day,'signal','Python 策略提交交易意图',{signalId,code,intent:{type,value}});
        while(remaining){const qty=Math.min(remaining,boardRule(code).maxOrder),order={id:`${runId}-order-${++orderSeq}`,signalId,code,side,quantity:qty,remaining:qty,filledQuantity:0,submittedAt:day+'T18:30:00+08:00',signalDate:day,status:'submitted',liquidityReferenceDate:day,dailyQuantityCap:tradeQuantity(code,data.bars[code][day].volume*.01,side,quantity(code)),reason:null};orders.push(order);created.push(order);log(day,'order','Python 策略委托已接收，等待后续交易日撮合',{orderId:order.id,code,side,quantity:qty});remaining-=qty;}
        return receipt(created);
      },
    };
  }
  function decisionContext(day,index,next){
    const context={date:day,tradingDayIndex:index,nextSessionDate:next,heldCodes:symbols.filter(code=>quantity(code)),cash:yuan(cash),equity:yuan(cash+valueAt(day)+corporate.receivable)};
    if(config.signalPositionContext)context.positionDetails=context.heldCodes.map(code=>{
      const cycle=positions[code].cycle,price=data.bars[code][day].close;cycle.peakPrice=Math.max(cycle.peakPrice||cycle.entryPrice,price);
      return {code,quantity:quantity(code),entryDate:cycle.entryDate,entryPrice:cycle.entryPrice,entryScore:cycle.entryScore,peakPrice:cycle.peakPrice,holdingDays:data.dates.indexOf(day)-data.dates.indexOf(cycle.entryDate)};
    });
    if(config.directOrders)context.orderGateway=orderGateway(day);
    return context;
  }
  function applySignal(day,plan){
    if(!plan||plan.status==='not_due')return;
    const selected=plan.selectedCodes;
    invariant(Array.isArray(selected)&&new Set(selected).size===selected.length&&selected.every(c=>symbols.includes(c)),'策略返回未知或重复证券');
    if(plan.targetQuantities!==undefined)invariant(config.signalPositionContext&&plan.targetQuantities&&Object.keys(plan.targetQuantities).every(code=>selected.includes(code)&&Number.isFinite(plan.targetQuantities[code])&&plan.targetQuantities[code]>=0),'策略目标数量无效');
    if(plan.targetExposure!==undefined)invariant(config.signalPositionContext&&Number.isFinite(plan.targetExposure)&&plan.targetExposure>=0&&plan.targetExposure<=portfolio.targetExposure,'策略目标仓位无效');
    const selectedSet=new Set(selected),equity=cash+valueAt(day)+corporate.receivable,weight=selected.length?Math.min((plan.targetExposure??portfolio.targetExposure)/selected.length,portfolio.maxSingleWeight):0;
    for(const order of pending()){order.status='cancelled';order.cancelledAt=day;log(day,'cancel','调仓信号取消上一轮剩余委托',{orderId:order.id});}
    const sig={id:`signal-${signals.length+1}`,date:day,availableAt:day+'T18:30:00+08:00',selectedCodes:selected,selected:selected.length===1?selected[0]:null,scores:plan.rankedCandidates||[],targetWeight:weight,adapter:plan.adapter||null,...(plan.targetQuantities?{targetQuantities:{...plan.targetQuantities},exitReasons:plan.exitReasons}: {})};
    signals.push(sig);log(day,'signal',plan.message||`核心量价调仓：入选${selected.length}只，单股目标${(weight*100).toFixed(3)}%`,{signalId:sig.id,scores:sig.scores,selectedCodes:selected});
    for(const code of symbols){
      if(!selectedSet.has(code)&&!quantity(code))continue;
      const target=selectedSet.has(code)?tradeQuantity(code,plan.targetQuantities?.[code]??equity*weight/fen(data.bars[code][day].close)):0;
      const delta=target-quantity(code);if(!delta)continue;
      const side=delta>0?'buy':'sell';let remaining=tradeQuantity(code,Math.abs(delta),side,quantity(code));
      if(!remaining){log(day,'quantity_constraint','目标差额不足板块最小交易单位，保留现金或持仓',{code,target,held:quantity(code)});continue;}
      while(remaining){
        const qty=Math.min(remaining,boardRule(code).maxOrder);
        const order={id:`${runId}-order-${++orderSeq}`,signalId:sig.id,code,side,quantity:qty,remaining:qty,filledQuantity:0,submittedAt:sig.availableAt,signalDate:day,status:'submitted',liquidityReferenceDate:day,dailyQuantityCap:tradeQuantity(code,data.bars[code][day].volume*.01,side,quantity(code)),reason:null};
        orders.push(order);log(day,'order','提交次交易日开盘委托',{orderId:order.id,code,side,quantity:qty});remaining-=qty;
      }
    }
  }
  if(!state&&signalMode==='previous_close')applySignal(data.baseDate,yield decisionContext(data.baseDate,-1,data.dates[0]));
  for(let i=state?.nextIndex||0;i<data.dates.length;i++){
    const day=data.dates[i],used=new Map(),fillsBefore=fills.length;
    const dayRules=typeof rules==='function'?rules(day):rules;
    const paidBefore=corporate.paid;corporate.process(day);cash+=corporate.paid-paidBefore;
    // Sells are processed before buys. Only historical volume, known at signal
    // time, determines the per-day cap; today's full-day volume is never read.
    const active=pending().sort((a,b)=>(a.side==='sell'?0:1)-(b.side==='sell'?0:1)||a.id.localeCompare(b.id));
    for(const order of active){
      if(order.signalDate>=day)continue;
      const bar=data.bars[order.code][day],p=positions[order.code];
      invariant(bar,`${day} ${order.code}委托缺少行情，可能涉及退市或数据缺口`);
      const defer=reason=>{order.reason=reason;log(day,'unfilled',reason,{orderId:order.id,code:order.code,remaining:order.remaining});};
      if(bar.tradestatus!=='1'){defer('来源明确标记停牌，保留委托');continue;}
      const rule=executionRule?executionRule(order.code,day,bar,snapshot.stocks[order.code]):boardRule(order.code);
      if((config.signalPositionContext||config.directOrders)&&order.side==='buy'&&!quantity(order.code)&&symbols.filter(code=>quantity(code)>0).length>=portfolio.maxHoldings){defer('原持仓尚未卖出，新增证券会超过最大持仓数量，保留买单等待');continue;}
      if(bar.isST==='1'&&!executionRule)throw Error(`${day} ${order.code}委托涉及ST专门规则，尚未验收`);
      const open=fen(bar.open),up=rule.unlimited?Infinity:rule.limitUp?fen(rule.limitUp):Math.round(fen(bar.preclose)*(1+rule.limit)),down=rule.unlimited?0:rule.limitDown?fen(rule.limitDown):Math.round(fen(bar.preclose)*(1-rule.limit));
      const price=Math.round(open*(1+(order.side==='buy'?1:-1)*dayRules.slippageBps/10000));
      if(order.side==='buy'&&(open>=up||price>=up)||order.side==='sell'&&(open<=down||price<=down)){defer('开盘或滑点价格触及价格限制，采用保守不成交假设');continue;}
      const usedKey=order.code+':'+order.side,cap=Math.max(0,order.dailyQuantityCap-(used.get(usedKey)||0));
      let amount=tradeQuantity(order.code,Math.min(order.remaining,cap),order.side,quantity(order.code));
      if(order.side==='sell')amount=tradeQuantity(order.code,Math.min(amount,p.lots.filter(l=>available(l,day)).reduce((n,l)=>n+l.quantity,0)),'sell',quantity(order.code));
      let charge=amount?feeFor(order.side,price,amount,dayRules):null;
      if(order.side==='buy')while(amount&&charge.gross+charge.total>cash){amount=tradeQuantity(order.code,amount-rule.step);charge=amount?feeFor('buy',price,amount,dayRules):null;}
      if(!amount){defer(order.side==='buy'?'可用现金或历史成交量限额不足':'T+1可卖数量或历史成交量限额不足');continue;}
      if(order.side==='buy'){
        if(!p.cycle)p.cycle={id:`${runId}-cycle-${++cycleSeq}`,security:order.code,entryDate:day,buyCost:0,sellNet:0};
        if(config.signalPositionContext&&p.cycle.entryPrice===undefined){p.cycle.entryPrice=yuan(price);p.cycle.peakPrice=yuan(price);p.cycle.entryScore=signals.find(signal=>signal.id===order.signalId)?.scores.find(row=>row.code===order.code)?.score??null;}
        p.lots.push({date:day,quantity:amount,cost:charge.gross+charge.total});
        p.cycle.buyCost+=charge.gross+charge.total;cash-=charge.gross+charge.total;
      }else{
        let left=amount,allocatedCost=0;
        for(const lot of p.lots){if(!left||!available(lot,day))continue;const take=Math.min(left,lot.quantity),cost=take===lot.quantity?lot.cost:Math.round(lot.cost*take/lot.quantity);lot.quantity-=take;lot.cost-=cost;left-=take;allocatedCost+=cost;}
        invariant(left===0,'卖出数量超过T+1可卖数量');p.lots=p.lots.filter(l=>l.quantity);
        cash+=charge.gross-charge.total;p.cycle.sellNet+=charge.gross-charge.total;realizedTotal+=charge.gross-charge.total-allocatedCost;
        if(!quantity(order.code)){p.cycle.exitDate=day;closedPositions.push(p.cycle);p.cycle=null;}
      }
      used.set(usedKey,(used.get(usedKey)||0)+amount);
      order.remaining-=amount;order.filledQuantity+=amount;order.status=order.remaining?'partial':'filled';order.reason=order.remaining?'剩余委托等待后续交易日':'已成交';
      for(const key of ['commission','stampDuty','transferFee'])fees[key]+=charge[key];
      const slippage=Math.abs(price-open)*amount;fees.slippageImpact+=slippage;
      const fill={id:`${runId}-fill-${++fillSeq}`,orderId:order.id,signalId:order.signalId,signalDate:order.signalDate,date:day,time:day+'T09:30:00+08:00',code:order.code,name:snapshot.stocks[order.code].name,side:order.side,
        quantity:amount,open:yuan(open),price:yuan(price),gross:yuan(charge.gross),commission:yuan(charge.commission),stampDuty:yuan(charge.stampDuty),transferFee:yuan(charge.transferFee),
        accountingFees:yuan(charge.total),slippageImpact:yuan(slippage),cashAfter:yuan(cash),cashDelta:yuan(order.side==='buy'?-charge.gross-charge.total:charge.gross-charge.total)};
      fills.push(fill);log(day,'fill',`${fill.name}${order.side==='buy'?'买入':'卖出'}${amount}股，价格${fill.price}，现金费用${fill.accountingFees}`,{orderId:order.id,fillId:fill.id,...fill});
      invariant(cash>=0,'现金为负');
    }
    corporate.capture(day);
    const market=valueAt(day),equity=cash+market+corporate.receivable;
    for(const code of symbols)if(data.bars[code][day]?.tradestatus==='1')priceDates[code]=day;
    const holdings=symbols.filter(c=>quantity(c)).map(code=>({code,name:snapshot.stocks[code].name,quantity:quantity(code),price:data.bars[code][day].close,priceDate:priceDates[code],stale:data.bars[code][day].tradestatus!=='1',
      marketValue:yuan(quantity(code)*fen(data.bars[code][day].close)),cost:yuan(positions[code].lots.reduce((n,l)=>n+l.cost,0)),sellable:positions[code].lots.filter(l=>available(l,day)).reduce((n,l)=>n+l.quantity,0),
      pendingBonusQuantity:positions[code].lots.filter(l=>l.availableDate&&l.availableDate>day).reduce((n,l)=>n+l.quantity,0)}));
    const cashLedger=initialCash+fills.reduce((n,f)=>n+fen(f.cashDelta),0)+corporate.paid;
    invariant(cashLedger===cash,'逐笔现金流水不平');
    invariant(symbols.every(c=>positions[c].lots.every(l=>Number.isInteger(l.quantity)&&l.quantity>0&&l.cost>=0)),'持仓数量或成本异常');
    invariant(corporate.receivable>=0,'红利应收为负');
    const bookCost=symbols.reduce((n,c)=>n+positions[c].lots.reduce((m,l)=>m+l.cost,0),0);
    invariant(initialCash+realizedTotal+corporate.income+market-bookCost===equity,'逐日损益与资产不平');
    daily.push({date:day,nav:equity/initialCash,benchmarkNav:data.benchmark[day]/data.benchmark[data.baseDate],cash:yuan(cash),marketValue:yuan(market),dividendsReceivable:yuan(corporate.receivable),equity:yuan(equity),holdings,balanceVariance:0});
    log(day,'valuation',`日终资产${yuan(equity)}，现金${yuan(cash)}，持仓市值${yuan(market)}，应收红利${yuan(corporate.receivable)}`,{equity:yuan(equity),cash:yuan(cash),dividendsReceivable:yuan(corporate.receivable),holdings});
    onProgress({processed:i+1,total:data.dates.length,date:day,strategy:{id:STRATEGY.id,name:STRATEGY.name},
      initial:{date:data.baseDate,nav:1,benchmarkNav:1,cash:yuan(initialCash),marketValue:0,dividendsReceivable:0,equity:yuan(initialCash),holdingsCount:0,fillCount:0,fillsToday:0},
      day:{date:day,nav:equity/initialCash,benchmarkNav:data.benchmark[day]/data.benchmark[data.baseDate],
        cash:yuan(cash),marketValue:yuan(market),dividendsReceivable:yuan(corporate.receivable),equity:yuan(equity),
        holdingsCount:holdings.length,fillCount:fills.length,fillsToday:fills.length-fillsBefore}});
    if(config.directOrders)yield decisionContext(day,i,data.dates[i+1]||null);
    else if(i<data.dates.length-1&&(signalMode==='first_close'||(i+1)%portfolio.rebalanceEveryTradingDays===0))applySignal(day,yield decisionContext(day,i,data.dates[i+1]));
    // Capture state now: final report orders may be changed by later fills or cancellations.
    onDay?.(structuredClone({date:day,account:daily.at(-1),orders,fills,signals,events,corporateActionLedger:corporate.entries}));
    if(stopAfterDate===day&&i<data.dates.length-1)return {kind:'account-checkpoint',checkpoint:checkpoint(i+1),frame:frame(),completed:false};
  }
  for(const order of pending()){order.status='expired';log(config.end,'expired','区间结束，剩余委托到期；持仓按市值保留',{orderId:order.id,remaining:order.remaining});}
  for(const cycle of closedPositions)cycle.netPnl=yuan(cycle.sellNet+(cycle.income||0)-cycle.buyCost);
  const feeValues=Object.fromEntries(Object.entries(fees).map(([k,v])=>[k,yuan(v)]));feeValues.dividendTax=yuan(corporate.tax);feeValues.accountingFees=yuan(fees.commission+fees.stampDuty+fees.transferFee);feeValues.totalCashCharges=yuan(fees.commission+fees.stampDuty+fees.transferFee+corporate.tax);
  const initial={date:data.baseDate,nav:1,benchmarkNav:1};
  const metrics=calculateBacktestMetrics({name:STRATEGY.name,frequency:'1d',initial,daily,closedPositions,fees:feeValues,
    provenance:{source:'strategy_execution',sourceName:'BaoStock / '+STRATEGY.id,feeStatus:'recorded'}},config.statistics||{});
  const last=daily.at(-1),openPositions=last.holdings;
  const realized=closedPositions.reduce((n,p)=>n+fen(p.netPnl),0);
  const openPnl=symbols.reduce((n,c)=>{const p=positions[c];return n+(p.cycle?(quantity(c)*fen(data.bars[c][config.end].close)+p.cycle.sellNet+(p.cycle.income||0)-p.cycle.buyCost):0);},0);
  const unrealized=symbols.reduce((n,c)=>{const held=quantity(c);return n+(held?held*fen(data.bars[c][config.end].close)-positions[c].lots.reduce((m,l)=>m+l.cost,0):0);},0);
  invariant(initialCash+realized+openPnl===fen(last.equity),'已实现/未实现盈亏与账户资产不平');
  invariant(initialCash+realizedTotal+corporate.income+unrealized===fen(last.equity),'部分平仓损益与剩余持仓成本不平');
  const configHash=createHash('sha256').update(JSON.stringify(config)).digest('hex');
  const corporateSummary=corporate.summary();
  const report={...metrics,status:'succeeded',runId,config,configHash,strategy:STRATEGY,actualRange:{...metrics.actualRange,requestedStart:config.start,requestedEnd:config.end},
    orders,fills,events,signals,daily,initial,closedPositions,openPositions,corporateActionLedger:corporate.entries,corporateActions:corporateSummary,
    finalAccount:{cash:last.cash,marketValue:last.marketValue,dividendsReceivable:last.dividendsReceivable,equity:last.equity,realizedPnl:yuan(realizedTotal+corporate.income),tradingRealizedPnl:yuan(realizedTotal),dividendIncome:yuan(corporate.income),unrealizedPnl:yuan(unrealized),closedCyclePnl:yuan(realized),openCyclePnl:yuan(openPnl)},
    dataAudit:data.audit,feeRules:typeof rules==='function'?{mode:'effective_date',versions:[...new Set(data.dates.map(d=>rules(d).id))]}:rules,engineVersion:ACCOUNT_ENGINE_VERSION,
    checks:{cashLedger:true,portfolioValuation:true,realizedAndOpenPnl:true,corporateActionLedger:true,dailyPnlBalance:true,nonnegativeCash:true,quantitySettlement:'T+1',allSignalsBeforeFills:fills.every(f=>f.signalDate<f.date),...((config.signalPositionContext||config.directOrders)?{maxHoldings:daily.every(day=>day.holdings.length<=portfolio.maxHoldings)}:{})},
    provenance:{...metrics.provenance,source:'strategy_execution',snapshotId:identity.snapshotId||null,strategyId:STRATEGY.id,engineVersion:ACCOUNT_ENGINE_VERSION,
      feeStatus:'recorded',corporateActionVersion:CORPORATE_ACTION_VERSION,corporateActionTaxNotice:corporateSummary.taxNotice,
      fractionalSharePolicy:corporateSummary.fractionalAllocation.policy,fractionalAllocation:corporateSummary.fractionalAllocation,feeTreatment:'逐笔扣除交易费用；红利税按显式模拟税率处理；滑点只进入成交价；指标层不重复扣费',
      boundary:STRATEGY.boundary,executionModel:'原价、收盘信号、次交易日开盘代理撮合、T+1；主板/创业板/科创板各自交易单位和价格限制；信号日已知成交量1%日限额；期末持仓按市值保留'}};
  return stopAfterDate?{kind:'account-checkpoint',checkpoint:checkpoint(data.dates.length),frame:frame(),completed:true,report}:report;
}
