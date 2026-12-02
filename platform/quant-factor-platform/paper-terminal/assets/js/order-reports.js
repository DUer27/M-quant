// Pure helpers shared by the visible table, order details and local report exports.
function defaultOrderFilter() {return {status:'all',symbol:'all',side:'all',source:'all',from:'',to:'',query:''};}
function replayOrderSource(order) {return order.instructionId?'external':order.strategyId?'strategy':'manual';}
function orderFilterError(filter) {
  for(const date of [filter.from,filter.to].filter(Boolean))if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date)return '请选择有效的委托起止日期';
  return filter.from&&filter.to&&filter.from>filter.to?'开始日期不能晚于结束日期':'';
}
function filterReplayOrderRows(orders,filter,includeArchived) {
  if(orderFilterError(filter))return [];
  const query=(filter.query||'').trim().toLowerCase();
  return orders.filter(order=>{
    const date=order.submittedDate||order.time||'';
    return (filter.status==='archived'?!!order.archived:!order.archived||includeArchived)&&
      (filter.status==='all'||filter.status==='archived'||order.status===filter.status)&&
      (filter.symbol==='all'||order.code===filter.symbol)&&(filter.side==='all'||order.side===filter.side)&&
      (!filter.source||filter.source==='all'||replayOrderSource(order)===filter.source)&&
      (!filter.from||date>=filter.from)&&(!filter.to||date<=filter.to)&&
      (!query||[order.id,order.code,order.name,order.strategyId,order.signalId,order.instructionId].some(value=>String(value||'').toLowerCase().includes(query)));
  });
}
function buildReplayOrderDetails(view,id) {
  const order=view.orders.find(o=>o.id===id);if(!order)throw Error('该委托不存在，请刷新后重试');
  const ids=new Set([id]);let changed=true;
  while(changed){changed=false;for(const row of view.orders)if(ids.has(row.id)||ids.has(row.replacesOrderId)||ids.has(row.replacementOrderId))for(const key of ['id','replacesOrderId','replacementOrderId'])if(row[key]&&!ids.has(row[key])){ids.add(row[key]);changed=true;}}
  return {order,source:replayOrderSource(order),chain:view.orders.filter(o=>ids.has(o.id)).reverse(),
    trades:view.trades.filter(t=>ids.has(t.id)),
    operations:(view.orderOperations||[]).filter(log=>log.orderIds.some(i=>ids.has(i))||ids.has(log.replacementOrderId)),
    receipt:(view.instructions?.receipts||[]).find(r=>r.orderId===id)||null};
}
function buildReplayOrderReport(view,filter,includeArchived,{format='json',at=new Date().toISOString()}={}) {
  const error=orderFilterError(filter);if(error)throw Error(error);
  const orders=filterReplayOrderRows(view.orders,filter,includeArchived),ids=new Set(orders.map(o=>o.id));
  if(format==='csv') {
    const cell=value=>{
      let text=value==null?'':String(value);
      if(typeof value==='string'&&/^[\s\uFEFF]*[=+@-]|^[\t\r\n]/.test(text))text="'"+text;
      return '"'+text.replace(/"/g,'""')+'"';
    };
    const header=['账户ID','账户版本','回放日期','委托ID','委托日期','代码','名称','来源','方向','限价(元)','数量(股)','状态','已删除','成交日','成交价(元)','资金预留(元)','原委托ID','改单新委托ID','备注'];
    const data=orders.map(o=>[view.id,view.revision,view.date,o.id,o.submittedDate,o.code,o.name,replayOrderSource(o),o.side,o.price,o.qty,o.status,!!o.archived,o.fillDate,o.fillPrice,o.reserve,o.replacesOrderId,o.replacementOrderId,o.note]);
    return {count:orders.length,mime:'text/csv;charset=utf-8',extension:'csv',content:'\uFEFF'+[header,...data].map(row=>row.map(cell).join(',')).join('\r\n')+'\r\n'};
  }
  if(format!=='json')throw Error('不支持的导出格式');
  const operations=(view.orderOperations||[]).filter(log=>log.orderIds.some(id=>ids.has(id))||ids.has(log.replacementOrderId)).map(log=>({id:log.id,operation:log.operation,at:log.at,date:log.date,resultRevision:log.resultRevision,
    originalOperationCount:log.count,matchingOrderIds:log.orderIds.filter(id=>ids.has(id)),matchingRows:log.rows.filter(row=>ids.has(row.id)),
    ...(ids.has(log.replacementOrderId)?{replacementOrderId:log.replacementOrderId}:{}),releasedCashForWholeOperation:log.releasedCash,financialImpactScope:'整次原操作，不按当前筛选拆分分摊'}));
  return {count:orders.length,mime:'application/json;charset=utf-8',extension:'json',content:JSON.stringify({schema:'paper.order-report.v1',exportedAt:at,mode:'historical',liveExecutionAllowed:false,
    account:{id:view.id,revision:view.revision,date:view.date,accountType:view.accountType||'single',dataHash:view.dataHash,integrity:view.integrity},filter:{...defaultOrderFilter(),...filter,includeArchived},orders,
    trades:view.trades.filter(t=>ids.has(t.id)),operations,
    note:'按页面当前已读取账户与筛选条件导出的只读报表；不含未来K线，不是可导入改账指令或真实成交认证。CSV股票代码请按文本导入；JSON保留原始六位代码。'},null,2)};
}
