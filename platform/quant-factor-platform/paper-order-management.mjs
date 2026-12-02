// User-facing order management keeps the complete ledger for reconciliation.
import {randomUUID} from 'node:crypto';

function reservations(s) {
  const shares={};let cash=0;
  for(const order of s.orders.filter(o=>o.status==='待成交')) {
    if(order.side==='buy')cash+=order.reserve;
    else shares[order.code]=(shares[order.code]||0)+order.qty;
  }
  return {cash,shares};
}
export function orderOperationImpact(before,after,{operation,ids,date}) {
  const a=reservations(before),b=reservations(after),selected=ids.map(id=>before.orders.find(o=>o.id===id));
  if(selected.some(o=>!o))throw Error('操作记录的原委托不存在');
  const codes=[...new Set(selected.map(o=>o.code))];
  return {operation,accountId:before.id,revision:before.revision,date,orderIds:[...ids],count:ids.length,
    pendingCount:selected.filter(o=>o.status==='待成交').length,endedCount:selected.filter(o=>o.status!=='待成交').length,
    releasedCash:(a.cash-b.cash)/100,beforeReservedCash:a.cash/100,afterReservedCash:b.cash/100,
    cash:after.cash/100,afterAvailableCash:(after.cash-b.cash)/100,
    releasedShares:Object.fromEntries(codes.map(code=>[code,(a.shares[code]||0)-(b.shares[code]||0)]).filter(([,qty])=>qty!==0)),
    rows:selected.map(o=>({id:o.id,code:o.code,name:o.name,side:o.side,price:o.price/100,qty:o.qty,beforeStatus:o.status,afterStatus:after.orders.find(n=>n.id===o.id)?.status,afterArchived:!!after.orders.find(n=>n.id===o.id)?.archived})),
    note:operation==='restore'?'仅恢复记录显示，不重新挂单；不会解冻或冻结资金。':operation==='archive'?'待成交先撤单释放预留，已结束仅隐藏；不改写成交和流水。':operation==='cancel'?'仅撤销所选待成交委托并释放预留，不改变持仓和已成交记录。':'仅记录委托管理变化；不代表已成交。'};
}
export function recordOrderOperation(before,after,body,{date,now}) {
  const previous=before.orderOperations||[];
  if(previous.length>=2000)throw Error('本账户已达2000条操作记录，请导出并另建账户后继续');
  let ids;
  if(body.action==='order')ids=[after.orders[0].id];
  else ids=body.action==='batch-orders'?body.order_ids:[body.order_id];
  // For new orders use a projection containing the newly created order, but the original reservation totals.
  let impact;
  if(body.action==='order') {
    impact=orderOperationImpact(after,after,{operation:'new',ids,date});
    const a=reservations(before),b=reservations(after);impact.revision=before.revision;impact.releasedCash=(a.cash-b.cash)/100;impact.beforeReservedCash=a.cash/100;impact.afterReservedCash=b.cash/100;impact.afterAvailableCash=(after.cash-b.cash)/100;
    const code=after.orders[0].code;if(after.orders[0].side==='sell')impact.releasedShares={[code]:-(after.orders[0].qty)};
  }else impact=orderOperationImpact(before,after,{operation:body.action==='batch-orders'?body.operation:({'amend-order':'amend','archive-order':'archive','restore-order':'restore',cancel:'cancel'})[body.action],ids,date});
  after.orderOperations=[...previous,{...impact,id:randomUUID(),at:now,resultRevision:before.revision+1,
    ...(body.action==='amend-order'?{replacementOrderId:after.orders[0].id}:{})}];
  return after;
}

export function batchReplayOrders(state,body,{cancel,date,now}) {
  const ids=body.order_ids,operation=body.operation;
  if(!['cancel','archive','restore'].includes(operation))throw Error('批量操作仅支持撤单、删除或恢复记录');
  if(!Array.isArray(ids)||ids.length<1||ids.length>100||new Set(ids).size!==ids.length||ids.some(id=>typeof id!=='string'||!id.length||id.length>160))throw Error('每次请选择1—100笔不重复的委托');
  const orders=ids.map(id=>{const order=state.orders.find(o=>o.id===id);if(!order)throw Error('所选委托不存在，请刷新后重新选择');return order;});
  for(const order of orders) {
    if(operation==='cancel'&&(order.status!=='待成交'||order.archived))throw Error('批量撤单仅支持未删除的待成交挂单；本次未执行任何撤单');
    if(operation==='archive'&&order.archived)throw Error('选中了已删除记录，请重新选择；本次未执行删除');
    if(operation==='restore'&&!order.archived)throw Error('批量恢复仅支持已删除记录；本次未执行恢复');
  }
  let next=structuredClone(state);
  // Preserve the input ledger if validation or any individual mutation fails.
  for(const order of orders) {
    if(operation==='cancel')next=cancel(next,order.id);
    else next=manageReplayOrder(next,{action:operation==='archive'?'archive-order':'restore-order',order_id:order.id},{cancel,date,now});
  }
  next.lastAction=operation==='cancel'?'已批量撤销'+ids.length+'笔挂单并释放预留':operation==='archive'?'已批量删除'+ids.length+'笔记录，待成交先撤单，可恢复查看':'已恢复'+ids.length+'笔记录显示；不会重新挂单';
  return next;
}

export function manageReplayOrder(state,body,{place,cancel,date,now}) {
  const current=state.orders.find(o=>o.id===body.order_id);
  if(!current)throw Error('委托不存在，请刷新后重试');
  if(body.action==='amend-order') {
    if(current.status!=='待成交'||current.archived)throw Error('只有未删除的待成交挂单可以修改；历史委托可用“以此新建”');
    if(current.strategyId||current.instructionId)throw Error('策略委托请先撤销，再以手工委托新建，避免改写策略原始意图');
    if((body.code!==undefined&&body.code!==current.code)||(body.side!==undefined&&body.side!==current.side))throw Error('改单不能改变股票或方向，请另行新建挂单');
    if(current.submittedDate!==date)throw Error('挂单日期与当前回放日不一致，请撤销后重新新建');
    if(body.price===current.price/100&&body.qty===current.qty)throw Error('价格和数量未变化，无需改单');
    // Cancellation and validation happen in memory; a failed replacement never releases the original reservation.
    let next=cancel(state,current.id);
    next=place(next,{code:current.code,side:current.side,price:body.price,qty:body.qty});
    const replacement=next.orders[0],old=next.orders.find(o=>o.id===current.id);
    Object.assign(old,{replacementOrderId:replacement.id,amendedAt:now,note:'已改单，新委托 '+replacement.id+'；原价格和数量保留'});
    Object.assign(replacement,{replacesOrderId:old.id,note:'改单新委托，重新排队；原委托 '+old.id});
    next.lastAction='改单成功：撤销原委托并重新预留，新委托重新排队，尚未成交';return next;
  }
  if(body.action==='archive-order') {
    if(current.archived)throw Error('该委托已删除，可在“显示已删除记录”中恢复');
    const next=current.status==='待成交'?cancel(state,current.id):structuredClone(state),order=next.orders.find(o=>o.id===current.id);
    Object.assign(order,{archived:true,archivedAt:now,archivedDate:date});
    next.lastAction=current.status==='待成交'?'已删除挂单：先撤销并释放预留，再从列表隐藏；可恢复记录':'历史委托已从列表隐藏，账本记录与成交流水保留，可恢复显示';return next;
  }
  if(body.action==='restore-order') {
    if(!current.archived)throw Error('该记录未删除，无需恢复');
    const next=structuredClone(state),order=next.orders.find(o=>o.id===current.id);
    Object.assign(order,{archived:false,restoredAt:now});
    next.lastAction='委托记录已恢复显示；不恢复挂单、不撤销成交，如需交易请以此新建';return next;
  }
  throw Error('不支持的委托管理操作');
}

export function auditOrderManagement(state) {
  const errors=[];
  for(const order of state.orders) {
    if(order.archived!==undefined&&typeof order.archived!=='boolean')errors.push('委托删除标记无效');
    if(order.archived&&order.status==='待成交')errors.push('已删除委托仍处于待成交状态');
    if(order.replacementOrderId) {
      const replacement=state.orders.find(o=>o.id===order.replacementOrderId);
      if(order.status!=='已撤单'||!replacement||replacement.replacesOrderId!==order.id||replacement.id===order.id||replacement.code!==order.code||replacement.side!==order.side||state.orders.indexOf(replacement)>=state.orders.indexOf(order))errors.push('改单关联记录不一致');
    }
    if(order.replacesOrderId&&!state.orders.some(o=>o.id===order.replacesOrderId&&o.replacementOrderId===order.id))errors.push('改单新委托缺少原委托关联');
  }
  const operations=state.orderOperations||[];
  if(!Array.isArray(operations)||operations.length>2000)return [...errors,'委托操作记录无效'];
  if(new Set(operations.map(o=>o.id)).size!==operations.length)errors.push('委托操作记录ID重复');
  for(const operation of operations) {
    if(typeof operation.id!=='string'||!['new','amend','cancel','archive','restore'].includes(operation.operation)||!Array.isArray(operation.rows)||operation.rows.length!==operation.count||!Number.isFinite(operation.releasedCash)||!Number.isFinite(operation.afterAvailableCash)||operation.afterAvailableCash<0||!Number.isFinite(Date.parse(operation.at)))errors.push('委托操作记录字段无效');
    if(operation.accountId!==state.id||!Number.isSafeInteger(operation.resultRevision)||operation.resultRevision<1||operation.resultRevision>state.revision||!Array.isArray(operation.orderIds)||!operation.orderIds.length||operation.orderIds.length!==operation.count||operation.orderIds.some(id=>!state.orders.some(o=>o.id===id))||operation.replacementOrderId&&!state.orders.some(o=>o.id===operation.replacementOrderId))errors.push('委托操作记录关联无效');
  }
  return errors;
}
