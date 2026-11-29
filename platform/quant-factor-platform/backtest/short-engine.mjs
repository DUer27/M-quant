import {createHash} from 'node:crypto';
import {calculateBacktestMetrics} from './metrics.mjs';
import {VALIDATION_STRATEGY as STRATEGY,FEE_RULES,validateShortConfig,validateShortData} from './short-data.mjs';

export const SHORT_ENGINE_VERSION='1.0.0';
const fen=value=>Math.round(value*100+1e-7);
const yuan=value=>value/100;
const lots=qty=>Math.floor(Math.max(0,qty)/100)*100;
const invariant=(ok,message)=>{if(!ok)throw Error('账户核验失败：'+message);};
export function feeFor(side,priceCents,quantity){
  const gross=priceCents*quantity;
  const commission=Math.max(fen(FEE_RULES.minimumCommission),Math.round(gross*FEE_RULES.commissionRate));
  const stampDuty=side==='sell'?Math.round(gross*FEE_RULES.stampDutySellRate):0;
  const transferFee=Math.round(gross*FEE_RULES.transferRate);
  return {gross,commission,stampDuty,transferFee,total:commission+stampDuty+transferFee};
}
export function runShortBacktest(snapshot,input={},identity={},onProgress=()=>{}){
  const config=validateShortConfig(input),data=validateShortData(snapshot,config);
  const runId=identity.runId||'standalone',symbols=STRATEGY.symbols;
  const initialCash=fen(config.initialCash);let cash=initialCash,orderSeq=0,eventSeq=0,fillSeq=0,cycleSeq=0,realizedTotal=0;
  const positions=Object.fromEntries(symbols.map(code=>[code,{code,lots:[],cycle:null}]));
  const orders=[],fills=[],events=[],signals=[],daily=[],closedPositions=[];
  const fees={commission:0,stampDuty:0,transferFee:0,slippageImpact:0};
  const log=(date,type,message,extra={})=>events.push({...extra,id:++eventSeq,date,type,message});
  const quantity=code=>positions[code].lots.reduce((n,l)=>n+l.quantity,0);
  const valueAt=day=>symbols.reduce((n,c)=>n+quantity(c)*fen(data.bars[c][day].close),0);
  const pending=()=>orders.filter(o=>['submitted','partial'].includes(o.status));
  function signal(day){
    const index=data.historyDates.indexOf(day),prior=data.historyDates[index-STRATEGY.lookback];
    invariant(!!prior,'信号预热不足');
    const ranked=symbols.filter(code=>data.bars[code][day].tradestatus==='1').map(code=>({code,score:data.bars[code][day].close/data.bars[code][prior].close-1}))
      .sort((a,b)=>b.score-a.score||a.code.localeCompare(b.code));
    const selected=ranked[0]?.score>0?ranked[0].code:null;
    const equity=cash+valueAt(day);
    for(const order of pending()){order.status='cancelled';order.cancelledAt=day;log(day,'cancel','调仓信号取消上一轮剩余委托',{orderId:order.id});}
    const sig={id:`signal-${signals.length+1}`,date:day,availableAt:day+'T18:30:00+08:00',selected,scores:ranked,targetWeight:selected?STRATEGY.targetWeight:0};signals.push(sig);
    log(day,'signal',selected?'10日动量最高且为正，目标配置90%：'+selected:'三个候选动量均非正，目标持有现金',{signalId:sig.id,scores:ranked});
    for(const code of symbols){
      const target=code===selected?lots(equity*STRATEGY.targetWeight/fen(data.bars[code][day].close)):0;
      const delta=target-quantity(code);if(!delta)continue;
      let unsubmitted=Math.abs(delta);
      while(unsubmitted){
      const orderQuantity=Math.min(unsubmitted,1_000_000);
      const order={id:`${runId}-order-${++orderSeq}`,signalId:sig.id,code,side:delta>0?'buy':'sell',quantity:orderQuantity,remaining:orderQuantity,filledQuantity:0,
        submittedAt:sig.availableAt,signalDate:day,status:'submitted',liquidityReferenceDate:day,
        dailyQuantityCap:lots(data.bars[code][day].volume*.01),reason:null};
      orders.push(order);log(day,'order','提交次交易日开盘委托',{orderId:order.id,code,side:order.side,quantity:order.quantity});
      unsubmitted-=orderQuantity;
      }
    }
  }
  signal(data.baseDate);
  for(let i=0;i<data.dates.length;i++){
    const day=data.dates[i],used=new Map();
    // Sells are processed before buys. Only historical volume, known at signal
    // time, determines the per-day cap; today's full-day volume is never read.
    const active=pending().sort((a,b)=>(a.side==='sell'?0:1)-(b.side==='sell'?0:1)||a.id.localeCompare(b.id));
    for(const order of active){
      if(order.signalDate>=day)continue;
      const bar=data.bars[order.code][day],p=positions[order.code];
      const defer=reason=>{order.reason=reason;log(day,'unfilled',reason,{orderId:order.id,code:order.code,remaining:order.remaining});};
      if(bar.tradestatus!=='1'){defer('来源明确标记停牌，保留委托');continue;}
      const open=fen(bar.open),up=Math.round(fen(bar.preclose)*1.1),down=Math.round(fen(bar.preclose)*.9);
      const price=Math.round(open*(1+(order.side==='buy'?1:-1)*FEE_RULES.slippageBps/10000));
      if(order.side==='buy'&&(open>=up||price>=up)||order.side==='sell'&&(open<=down||price<=down)){defer('开盘或滑点价格触及价格限制，采用保守不成交假设');continue;}
      const usedKey=order.code+':'+order.side,cap=Math.max(0,order.dailyQuantityCap-(used.get(usedKey)||0));
      let amount=lots(Math.min(order.remaining,cap));
      if(order.side==='sell')amount=lots(Math.min(amount,p.lots.filter(l=>l.date<day).reduce((n,l)=>n+l.quantity,0)));
      let charge=amount?feeFor(order.side,price,amount):null;
      if(order.side==='buy')while(amount&&charge.gross+charge.total>cash){amount-=100;charge=amount?feeFor('buy',price,amount):null;}
      if(!amount){defer(order.side==='buy'?'可用现金或历史成交量限额不足':'T+1可卖数量或历史成交量限额不足');continue;}
      if(order.side==='buy'){
        if(!p.cycle)p.cycle={id:`${runId}-cycle-${++cycleSeq}`,security:order.code,entryDate:day,buyCost:0,sellNet:0};
        p.lots.push({date:day,quantity:amount,cost:charge.gross+charge.total});
        p.cycle.buyCost+=charge.gross+charge.total;cash-=charge.gross+charge.total;
      }else{
        let left=amount,allocatedCost=0;
        for(const lot of p.lots){if(!left||lot.date>=day)continue;const take=Math.min(left,lot.quantity),cost=take===lot.quantity?lot.cost:Math.round(lot.cost*take/lot.quantity);lot.quantity-=take;lot.cost-=cost;left-=take;allocatedCost+=cost;}
        invariant(left===0,'卖出数量超过T+1可卖数量');p.lots=p.lots.filter(l=>l.quantity);
        cash+=charge.gross-charge.total;p.cycle.sellNet+=charge.gross-charge.total;realizedTotal+=charge.gross-charge.total-allocatedCost;
        if(!quantity(order.code)){closedPositions.push({...p.cycle,exitDate:day,netPnl:yuan(p.cycle.sellNet-p.cycle.buyCost)});p.cycle=null;}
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
    const market=valueAt(day),equity=cash+market;
    const holdings=symbols.filter(c=>quantity(c)).map(code=>({code,name:snapshot.stocks[code].name,quantity:quantity(code),price:data.bars[code][day].close,
      marketValue:yuan(quantity(code)*fen(data.bars[code][day].close)),cost:yuan(positions[code].lots.reduce((n,l)=>n+l.cost,0)),sellable:positions[code].lots.filter(l=>l.date<day).reduce((n,l)=>n+l.quantity,0)}));
    const cashLedger=initialCash+fills.reduce((n,f)=>n+fen(f.cashDelta),0);
    invariant(cashLedger===cash,'逐笔现金流水不平');
    invariant(symbols.every(c=>positions[c].lots.every(l=>Number.isInteger(l.quantity)&&l.quantity>0&&l.cost>=0)),'持仓数量或成本异常');
    daily.push({date:day,nav:equity/initialCash,benchmarkNav:data.benchmark[day]/data.benchmark[data.baseDate],cash:yuan(cash),marketValue:yuan(market),equity:yuan(equity),holdings,balanceVariance:0});
    log(day,'valuation',`日终资产${yuan(equity)}，现金${yuan(cash)}，持仓市值${yuan(market)}`,{equity:yuan(equity),cash:yuan(cash),holdings});
    onProgress({processed:i+1,total:data.dates.length,date:day});
    if(i<data.dates.length-1&&(i+1)%STRATEGY.rebalanceDays===0)signal(day);
  }
  for(const order of pending()){order.status='expired';log(config.end,'expired','区间结束，剩余委托到期；持仓按市值保留',{orderId:order.id,remaining:order.remaining});}
  const feeValues=Object.fromEntries(Object.entries(fees).map(([k,v])=>[k,yuan(v)]));feeValues.accountingFees=yuan(fees.commission+fees.stampDuty+fees.transferFee);
  const initial={date:data.baseDate,nav:1,benchmarkNav:1};
  const metrics=calculateBacktestMetrics({name:STRATEGY.name,frequency:'1d',initial,daily,closedPositions,fees:feeValues,
    provenance:{source:'strategy_execution',sourceName:'BaoStock固定样本 / '+STRATEGY.id,feeStatus:'recorded'}});
  const last=daily.at(-1),openPositions=last.holdings;
  const realized=closedPositions.reduce((n,p)=>n+fen(p.netPnl),0);
  const openPnl=symbols.reduce((n,c)=>{const p=positions[c];return n+(p.cycle?(quantity(c)*fen(data.bars[c][config.end].close)+p.cycle.sellNet-p.cycle.buyCost):0);},0);
  const unrealized=symbols.reduce((n,c)=>n+quantity(c)*fen(data.bars[c][config.end].close)-positions[c].lots.reduce((m,l)=>m+l.cost,0),0);
  invariant(initialCash+realized+openPnl===fen(last.equity),'已实现/未实现盈亏与账户资产不平');
  invariant(initialCash+realizedTotal+unrealized===fen(last.equity),'部分平仓损益与剩余持仓成本不平');
  const configHash=createHash('sha256').update(JSON.stringify(config)).digest('hex');
  return {...metrics,status:'succeeded',runId,config,configHash,strategy:STRATEGY,actualRange:{...metrics.actualRange,requestedStart:config.start,requestedEnd:config.end},
    orders,fills,events,signals,daily,initial,closedPositions,openPositions,finalAccount:{cash:last.cash,marketValue:last.marketValue,equity:last.equity,realizedPnl:yuan(realizedTotal),unrealizedPnl:yuan(unrealized),closedCyclePnl:yuan(realized),openCyclePnl:yuan(openPnl)},
    dataAudit:data.audit,feeRules:FEE_RULES,engineVersion:SHORT_ENGINE_VERSION,
    checks:{cashLedger:true,portfolioValuation:true,realizedAndOpenPnl:true,nonnegativeCash:true,quantitySettlement:'T+1',allSignalsBeforeFills:fills.every(f=>f.signalDate<f.date)},
    provenance:{...metrics.provenance,source:'strategy_execution',snapshotId:identity.snapshotId||null,strategyId:STRATEGY.id,engineVersion:SHORT_ENGINE_VERSION,
      feeStatus:'recorded',feeTreatment:'成交引擎逐笔扣除现金费用；滑点只进入成交价；指标层不重复扣费',
      boundary:STRATEGY.boundary,executionModel:'主板原价、收盘信号、次交易日开盘、T+1；前一已知信号日成交量的1%为日成交上限；触及价格限制保守不成交；期末持仓按市值保留'}};
}
