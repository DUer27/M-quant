// Built-in historical example, deliberately independent of market downloads and real trading.
import {createHash} from 'node:crypto';
export const EXAMPLE_STRATEGY=Object.freeze({id:'ma5-20.v1',name:'MA5/MA20趋势示例',fast:5,slow:20,maxExposure:.2,scope:'historical-replay'});

export function strategySignal({bars,positionQty}) {
  if(!Array.isArray(bars)||bars.length<20)return {signal:'HOLD',reason:'不足20根日线，等待预热',fast:null,slow:null};
  const closes=bars.slice(-20).map(b=>b.c);
  if(closes.some(c=>!Number.isInteger(c)||c<=0))throw Error('策略收盘序列无效');
  const fast=closes.slice(-5).reduce((n,c)=>n+c,0)/5,slow=closes.reduce((n,c)=>n+c,0)/20;
  const signal=fast>slow&&positionQty===0?'BUY':fast<slow&&positionQty>0?'SELL':'HOLD';
  return {signal,fast:fast/100,slow:slow/100,reason:signal==='BUY'?'短均线高于长均线且无持仓':signal==='SELL'?'短均线低于长均线且有持仓':'目标持仓不变'};
}
export function configureReplayStrategy(state,{strategy_id,enabled}) {
  if(strategy_id!==EXAMPLE_STRATEGY.id||typeof enabled!=='boolean')throw Error('请选择受支持的历史示例策略和启停状态');
  if(state.mode!=='historical'||state.source!=='tdx.local.daily'||state.adjust!=='none')throw Error('示例策略仅允许在通达信历史回放运行');
  const s=structuredClone(state),old=s.strategy;
  s.strategy={...EXAMPLE_STRATEGY,enabled,lastDate:old?.lastDate||null,logs:old?.logs||[]};
  if(!enabled)for(const o of s.orders)if(o.strategyId===EXAMPLE_STRATEGY.id&&!o.instructionId&&o.status==='待成交'){o.status='已撤单';o.reserve=0;o.note='暂停历史策略，释放策略委托预留';}
  s.lastAction=enabled?'历史示例策略已启用，下一次评估/推进才会计算信号':'历史示例策略已暂停，未成交策略委托已撤销；手工委托与持仓保留';
  return s;
}
export function evaluateReplayStrategy(state,{order,reserved,fee}) {
  if(!state.strategy?.enabled)return structuredClone(state);
  const date=state.bars[state.cursor].d;
  if(state.strategy.lastDate===date)return structuredClone(state);
  if(state.strategy.id!==EXAMPLE_STRATEGY.id||state.mode!=='historical'||state.source!=='tdx.local.daily'||state.adjust!=='none')throw Error('策略运行范围或版本无效');
  let s=structuredClone(state);
  // The signal function receives exactly the currently visible history, never the rest of the pinned snapshot.
  const visible=s.bars.slice(0,s.cursor+1),plan=strategySignal({bars:visible,positionQty:s.position.qty}),held=reserved(s);
  const close=visible.at(-1).c,equity=s.cash+close*s.position.qty;
  const record={id:s.id+':'+date+':'+EXAMPLE_STRATEGY.id,date,strategyId:EXAMPLE_STRATEGY.id,...plan,
    status:'hold',reason:plan.reason,orderId:null,qty:0,limitPrice:close/100,
    inputHash:createHash('sha256').update(JSON.stringify(visible)).digest('hex'),visibleBars:visible.length,
    risk:{availableCash:(s.cash-held.cash)/100,reservedCash:held.cash/100,maxEntryBudget:Math.floor(equity*.2)/100,positionQty:s.position.qty}};
  const block=reason=>{record.status='blocked';record.reason=reason;};
  if(plan.signal!=='HOLD') {
    if(s.cursor>=s.bars.length-1)block('回放已到末尾，无下一数据日可执行');
    else if(s.orders.some(o=>o.status==='待成交'))block('已有待成交委托，避免策略和手工委托叠加');
    else {
      let qty=s.position.qty-held.shares;
      if(plan.signal==='BUY') {
        const budget=Math.min(s.cash-held.cash,Math.floor(equity*.2));
        qty=Math.min(10000000,Math.floor(budget/(close*100))*100);
        while(qty>=100&&close*qty+fee('buy',close*qty).total>budget)qty-=100;
        if(qty<100)block('20%入场预算或可用资金不足一手及费用');
      }else qty=Math.floor(qty/100)*100;
      if(record.status!=='blocked') {
        const id='S-'+date+'-'+s.id;
        try{
          s=order(s,{id,side:plan.signal==='BUY'?'buy':'sell',price:close/100,qty});
          const o=s.orders.find(o=>o.id===id);o.strategyId=EXAMPLE_STRATEGY.id;o.signalId=record.id;
          Object.assign(record,{status:'queued',orderId:id,qty,reason:plan.reason+'；按当前收盘价提交下一日限价委托'});
        }catch(e){block(e.message);}
      }
    }
  }
  s.strategy={...s.strategy,lastDate:date,logs:[...s.strategy.logs,record]};
  s.lastAction=`策略评估 ${date}：${plan.signal} · ${record.reason}`;return s;
}
