// External callers supply order intent only. Prices for fills still come from the pinned replay.
import {createHash} from 'node:crypto';
import {validHistoryBinding} from './paper-history-sources.mjs';

export const INSTRUCTION_SCHEMA='paper.order.v1';
const fields=['schema','instruction_id','strategy_id','strategy_version','signal_id','mode','code','signal_date','data_hash','side','order_type','limit_price','quantity'];
const identifier=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(v);
export function normalizeInstruction(value) {
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==fields.length||Object.keys(value).some(k=>!fields.includes(k)))throw Error('指令字段不完整或含未知字段；只接收 paper.order.v1 买卖意图');
  if(value.schema!==INSTRUCTION_SCHEMA||value.mode!=='historical'||value.order_type!=='limit')throw Error('仅接收历史模拟的限价指令；目标组合、实时或真实交易指令不支持');
  for(const key of ['instruction_id','strategy_id','strategy_version','signal_id'])if(!identifier(value[key]))throw Error('指令与策略标识需为1—96位字母、数字或 . _ : -');
  if(!/^\d{6}$/.test(value.code)||typeof value.code!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value.signal_date)||typeof value.signal_date!=='string'||!Number.isFinite(Date.parse(value.signal_date))||new Date(value.signal_date).toISOString().slice(0,10)!==value.signal_date)throw Error('股票代码或信号日期无效');
  if(typeof value.data_hash!=='string'||! /^[a-f0-9]{64}$/.test(value.data_hash))throw Error('缺少固定行情快照标识');
  if(!['buy','sell'].includes(value.side)||!Number.isInteger(value.quantity)||value.quantity<100||value.quantity>10000000||value.quantity%100)throw Error('指令方向或数量无效，仅支持100股整数倍');
  const p=value.limit_price;
  if(typeof p!=='number'||!Number.isFinite(p)||p<=0||p>1000000||Math.abs(p*100-Math.round(p*100))>1e-5)throw Error('限价需为正数且精确到分');
  return Object.fromEntries(fields.map(key=>[key,value[key]]));
}
export const instructionHash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function configureInstructions(state,{enabled}) {
  if(typeof enabled!=='boolean'||state.mode!=='historical')throw Error('接收开关仅支持历史模拟');
  if(enabled&&state.strategy?.enabled)throw Error('先暂停内置示例策略，再接收外部指令');
  const s=structuredClone(state);
  s.instructions={enabled,receipts:s.instructions?.receipts||[]};
  if(!enabled)for(const o of s.orders)if(o.instructionId&&o.status==='待成交'){o.status='已撤单';o.reserve=0;o.note='关闭外部指令接收，撤销该通道挂单并释放预留';}
  s.lastAction=enabled?'外部模拟指令接收已开启；仍需提交指令及推进历史日':'外部指令接收已关闭，通道未成交委托已撤销';
  return s;
}
export function instructionDecision(s,input,{order,reserved,fee,portfolioContext}) {
  const reject=(code,reason)=>({accepted:false,code,reason});
  if(!s.instructions?.enabled)return reject('channel_disabled','外部指令接收未开启');
  if(s.mode!=='historical'||!validHistoryBinding(s))return reject('unsupported_account','只支持已绑定独立来源的不复权历史模拟账户');
  const context=portfolioContext?portfolioContext(s,input.code):{isPortfolio:false,date:s.bars[s.cursor].d,remaining:s.bars.length-s.cursor-1,symbolExists:input.code===s.code,bar:s.bars[s.cursor],position:s.position,held:reserved(s),equity:s.cash+s.bars[s.cursor].c*s.position.qty,staleHeldCodes:[]};
  if(!context.symbolExists)return reject('symbol_mismatch','指令股票不在当前账户股票池中');
  if(input.signal_date!==context.date)return reject('date_mismatch','信号日必须等于账户当前回放日，过期和未来信号均不执行');
  if(input.data_hash!==s.dataHash)return reject('data_mismatch','信号使用的行情快照与账户不一致');
  if(s.strategy?.enabled)return reject('strategy_conflict','内置示例策略仍开启，避免两个策略同时控制账户');
  if(context.remaining<=0)return reject('end_of_replay','回放已到末尾，无下一数据日');
  if(context.bar?.d!==context.date)return reject('missing_current_bar','所选股票缺少当前回放日行情，禁止使用旧价执行指令');
  if(s.orders.some(o=>o.status==='待成交'&&(!context.isPortfolio||o.code===input.code)))return reject('pending_order',context.isPortfolio?'该股票已有待成交委托，避免手工和策略指令叠加':'已有待成交委托，请先处理，避免叠加指令');
  const {held,equity}=context;
  const risk={availableCash:(s.cash-held.cash)/100,reservedCash:held.cash/100,equity:equity/100,maxEntryBudget:Math.floor(equity*.2)/100,orderableShares:context.position.qty-held.shares,code:input.code,valuationDate:context.bar.d,staleHeldCodes:context.staleHeldCodes};
  if(input.side==='buy') {
    if(context.staleHeldCodes.length)return {...reject('stale_portfolio_valuation','已有持仓缺少当日估值，暂停新增策略买入；可处理有当日行情股票的卖出'),risk};
    const amount=Math.round(input.limit_price*100)*input.quantity;
    if(amount+fee('buy',amount).total>Math.floor(equity*.2))return {...reject('budget_exceeded','单次买入含费用超过当前权益20%的入场预算'),risk};
  }
  try {
    const next=order(s,{side:input.side,price:input.limit_price,qty:input.quantity,id:'I-'+instructionHash(input)});
    return {accepted:true,code:'queued',reason:'检查通过；仅提交下一数据日模拟委托，尚未成交',risk,next};
  }catch(e){return {...reject('order_rejected',e.message),risk};}
}
export function instructionReceipts(s) {
  return (s.instructions?.receipts||[]).map(r=>{
    const o=s.orders.find(o=>o.id===r.orderId);
    return {...r,orderStatus:o?.status||null,orderNote:o?.note||null,fillDate:o?.fillDate||null,fillPrice:o?.fillPrice?o.fillPrice/100:null};
  });
}
export function instructionContract() {
  return {schema:INSTRUCTION_SCHEMA,mode:'historical',accountTypes:['single','portfolio'],orderType:'limit',liveExecutionAllowed:false,
    endpoints:{state:'/paper/api/replay/state',preview:'/paper/api/replay/instruction-preview',submit:'/paper/api/replay/instruction-submit'},
    envelope:['account_id','expected_revision','instruction'],fields,
    limits:{maxBytes:16384,maxReceipts:500,buyBudgetFraction:.2},
    rules:['默认关闭接收；开启不自动下单','信号日与快照必须匹配当前回放','组合指令逐股提交，每股待成交互斥，其他股票共用资金预留','有持仓缺少当日估值时阻止策略新增买入，卖出逐股检查','单次买入含费预算不超过当前账户权益20%，不是组合持仓上限','同一账户指令ID只消费一次，拒绝记录也不可重用','同ID不同内容拒绝；相同内容重试返回原回执及当前状态','预检不保存、不预留；提交后需推进下一数据日撮合','不接受 signal.v1 目标组合，不执行策略代码']};
}
