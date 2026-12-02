import {createHash,randomUUID} from 'node:crypto';
import {isPortfolio,auditPortfolio,portfolioDate,exportPortfolio} from './paper-portfolio.mjs';
import {auditOrderManagement} from './paper-order-management.mjs';
import {validHistoryBinding,historySnapshotHash} from './paper-history-sources.mjs';

// Narrow recovery for the old account-ID-as-order-ID bug. Ambiguous execution history is refused.
export function recoverLegacyPending(s,{id=randomUUID(),timestamp=new Date().toISOString()}={}) {
  const audit=auditReplay(s);
  if(audit.ok||audit.errors.length!==1||audit.errors[0]!=='委托ID重复'||s.trades.length||s.flows.length||s.position.qty||s.position.cost||s.instructions?.receipts?.length||s.orderOperations?.length||s.strategy?.logs?.some(l=>l.orderId)||!s.orders.every(o=>o.status==='待成交'&&o.id===s.id&&!o.strategyId&&!o.instructionId))throw Error('不符合可明确恢复的旧版未成交委托场景，请保留原账本人工核查');
  const next=structuredClone(s);
  next.id=id;next.revision=1;next.updatedAt=timestamp;next.createdAt=timestamp;
  next.orders=next.orders.map((o,i)=>({...o,id:'recovered-'+id+'-'+i,legacyOrderId:o.id}));
  if(next.strategy)next.strategy={...next.strategy,enabled:false};next.instructions={enabled:false,receipts:[]};
  next.recovery={fromAccountId:s.id,fromRevision:s.revision,reason:'旧版手工委托错误复用账户ID；仅重编未成交委托ID，资金数量和预留不变',at:timestamp};
  next.lastAction='已另存修复副本：'+next.orders.length+'笔原手工挂单保留，推进前可逐笔核对或撤单';
  if(!auditReplay(next).ok)throw Error('修复副本未通过核对，未保存');return next;
}

// Reconcile stored ledgers; never repair balances silently.
export function auditReplay(s,{instructionAudit=true}={}) {
  if(isPortfolio(s))return auditPortfolio(s,{auditSingle:auditReplay});
  const errors=[];
  const check=(ok,message)=>{if(!ok)errors.push(message);};
  try {
    const integer=v=>Number.isSafeInteger(v)&&v>=0;
    check(s.schema==='paper-replay.v1'&&s.mode==='historical','账户类型无效');
    check(validHistoryBinding(s),'账户来源或复权口径无效');
    check(typeof s.id==='string'&&/^[0-9a-f-]{36}$/.test(s.id),'账户标识无效');
    check(integer(s.initialCash)&&integer(s.cash)&&integer(s.revision)&&s.revision>0,'资金或版本格式无效');
    check(Array.isArray(s.bars)&&Number.isInteger(s.cursor)&&s.cursor>=20&&s.cursor<s.bars.length,'回放游标无效');
    check(historySnapshotHash(s.bars,s.source)===s.dataHash,'固定行情快照校验失败');
    check(new Set(s.orders.map(o=>o.id)).size===s.orders.length,'委托ID重复');
    for(const error of auditOrderManagement(s))errors.push(error);
    check(new Set(s.trades.map(t=>t.id)).size===s.trades.length,'成交ID重复');
    check(s.orders.every(o=>['待成交','已成交','已撤单','已失效'].includes(o.status)),'委托状态无效');
    let cash=s.initialCash,qty=0,cost=0;const lots=[];
    const flows=[...s.flows].reverse(),trades=[...s.trades].reverse();
    check(flows.length===trades.length,'成交与资金流水数量不一致');
    for(const [i,t] of trades.entries()) {
      const o=s.orders.find(o=>o.id===t.id),f=flows[i];
      check(['buy','sell'].includes(t.side)&&integer(t.qty)&&t.qty>0&&integer(t.price)&&t.price>0&&t.amount===t.qty*t.price,'成交金额或方向无效');
      check(integer(t.fee)&&Object.values(t.fees).every(integer)&&t.fees.commission+t.fees.transfer+t.fees.stamp===t.fee&&t.fees.total===t.fee,'成交费用不一致');
      check(o?.status==='已成交'&&o.qty===t.qty&&o.fillPrice===t.price&&o.fillDate===t.date&&o.side===t.side&&o.filled===t.qty,'委托与成交不一致');
      check(t.code===s.code&&t.date<=s.bars[s.cursor].d&&o?.submittedDate<t.date,'成交股票或日期无效');
      const delta=t.side==='buy'?-(t.amount+t.fee):t.amount-t.fee;
      cash+=delta;
      check(f?.amount===delta&&f.balance===cash&&f.date===t.date,'资金流水与成交不一致');
      if(t.side==='buy'){qty+=t.qty;cost+=t.amount+t.fee;lots.push({day:t.date,qty:t.qty});}
      else {
        check(qty>=t.qty,'成交卖出超过持仓');cost=Math.round(cost*(qty-t.qty)/qty);qty-=t.qty;
        let left=t.qty;for(const l of lots){const take=Math.min(l.qty,left);if(take)check(l.day<t.date,'成交违反T+1');l.qty-=take;left-=take;}
      }
      check(cash>=0,'成交后资金为负');
    }
    check(cash===s.cash,'余额与资金流水不一致');
    check(qty===s.position.qty&&cost===s.position.cost,'持仓数量或成本与成交不一致');
    check(s.position.lots.every(l=>integer(l.qty)&&l.qty>0&&l.day<=s.bars[s.cursor].d)&&s.position.lots.reduce((n,l)=>n+l.qty,0)===qty,'持仓批次与数量不一致');
    check(JSON.stringify(lots.filter(l=>l.qty>0))===JSON.stringify(s.position.lots),'持仓批次日期或顺序与成交不一致');
    const pending=s.orders.filter(o=>o.status==='待成交');
    check(pending.every(o=>integer(o.reserve)&&integer(o.qty)&&o.qty>0),'委托预留格式无效');
    for(const o of pending) {
      const amount=o.price*o.qty,r=s.rules;
      const expected=o.side==='buy'?amount+Math.max(Math.round(amount*r.commission),r.minCommissionCents)+Math.round(amount*r.transfer):0;
      check(['buy','sell'].includes(o.side)&&o.reserve===expected,'委托预留与限价费用不一致');
    }
    check(pending.filter(o=>o.side==='buy').reduce((n,o)=>n+o.reserve,0)<=s.cash,'预留资金超过现金');
    check(pending.filter(o=>o.side==='sell').reduce((n,o)=>n+o.qty,0)<=qty,'预留股票超过持仓');
    check(s.orders.filter(o=>o.status!=='待成交').every(o=>o.reserve===0),'已结束委托仍占用预留');
    check(s.orders.filter(o=>o.status==='已成交').length===trades.length,'已成交委托缺少成交记录');
    if(instructionAudit) {
    const receipts=s.instructions?.receipts||[];
    check(new Set(receipts.map(r=>r.id)).size===receipts.length,'外部指令ID重复');
    for(const r of receipts) {
      check(r.hash===createHash('sha256').update(JSON.stringify(r.instruction)).digest('hex')&&r.id===r.instruction.instruction_id,'指令内容校验失败');
      if(r.accepted) {
        const o=s.orders.find(o=>o.id===r.orderId),input=r.instruction;
        check(!!o&&o.instructionId===r.id&&o.code===input.code&&o.strategyId===input.strategy_id&&o.strategyVersion===input.strategy_version&&o.signalId===input.signal_id&&o.side===input.side&&o.qty===input.quantity&&o.price===Math.round(input.limit_price*100),'指令回执与委托关联不一致');
        check(input.data_hash===s.dataHash&&o?.submittedDate===input.signal_date,'指令日期或快照与委托不一致');
      }else check(!r.orderId,'拒绝回执不应关联委托');
    }
    for(const o of s.orders.filter(o=>o.instructionId))check(receipts.some(r=>r.accepted&&r.orderId===o.id&&r.id===o.instructionId),'外部委托缺少接收回执');
    }
  }catch{errors.push('账本结构异常，无法完成核对');}
  return {ok:errors.length===0,errors:[...new Set(errors)],scope:'本地账本内部一致性；不代表券商对账或行情真实性验证'};
}

export function accountSummary(s) {
  const audit=auditReplay(s);
  return {id:s.id,code:s.code,name:s.name,accountType:isPortfolio(s)?'portfolio':'single',codes:isPortfolio(s)?s.instruments.map(i=>i.code):[s.code],date:isPortfolio(s)?portfolioDate(s):s.bars?.[s.cursor]?.d||null,updatedAt:s.updatedAt,revision:s.revision,integrity:audit};
}

export function exportReplay(s,view) {
  if(isPortfolio(s))return exportPortfolio(s,view,{audit:auditReplay});
  const equity=[];
  // Include only observed days. No future snapshot bars are exported.
  const fills=[...s.trades].reverse();let cash=s.initialCash,qty=0,index=0,peak=s.initialCash,maxDrawdown=0;
  for(const b of s.bars.slice(0,s.cursor+1)) {
    while(index<fills.length&&fills[index].date<=b.d) {
      const t=fills[index++];cash+=t.side==='buy'?-(t.amount+t.fee):t.amount-t.fee;qty+=t.side==='buy'?t.qty:-t.qty;
    }
    const total=cash+qty*b.c;peak=Math.max(peak,total);const drawdown=peak?(peak-total)/peak:0;maxDrawdown=Math.max(maxDrawdown,drawdown);
    equity.push({date:b.d,cash:cash/100,shares:qty,marketValue:qty*b.c/100,total:total/100,drawdown});
  }
  const {feed,...account}=view;
  return {schema:'paper.ledger.v1',mode:'historical',liveExecutionAllowed:false,account,integrity:auditReplay(s),equity,maxDrawdown,
    note:'仅导出当前已观测历史，含预热期。历史模型账本，不是实际成交或策略业绩认证。'};
}
