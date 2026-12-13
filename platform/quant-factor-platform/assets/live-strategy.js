const $=id=>document.getElementById(id),esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money=value=>Number.isFinite(value)?value.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2}):'—';
const clock=value=>value?new Date(value).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}):'—';
let state=null,busy=false,polling=false,formAccountId=null,setupAttempt=null,actionProblem=null;
async function request(route,body){const response=await fetch('/live-strategy-api/'+route,{...(body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});const data=await response.json();if(!response.ok)throw Error(data.error||'实时模拟接口异常');return data;}
const table=(headers,rows)=>rows.length?`<table><thead><tr>${headers.map(h=>`<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(row=>`<tr>${row.map(v=>`<td>${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody></table>`:'<div class="empty">暂无记录。</div>';
function render(next){state=next;const a=next.account,available=a?.available;
  if($('strategy').options.length<2){$('strategy').innerHTML=next.strategies.map(s=>`<option value="${esc(s.id)}">${esc(s.name)} · 盘中版</option>`).join('');}
  if(available&&next.config&&next.accountId!==formAccountId){
    const c=next.config;for(const [id,value]of [['strategy',c.strategyId],['codes',c.codes.join(',')],['cash',a.initialCash],['selection',c.selectionCount],['exposure',c.targetExposure*100],['weight',c.maxSingleWeight*100],['interval',c.evaluationSeconds]])$(id).value=value;
    formAccountId=next.accountId;
  }
  for(const id of ['strategy','codes','cash','selection','exposure','weight','interval'])$(id).disabled=busy||next.running;
  $('start').disabled=busy||!available||next.running||next.marketPhase!=='continuous';$('start').title=next.marketPhase==='continuous'?'使用最新报价开启自动模拟':'当前不在已知连续交易时段';
  $('pause').disabled=busy||!next.running;$('once').disabled=busy||!available||next.running;$('export').disabled=!available;$('prepare').disabled=busy||next.running;
  $('message').textContent=actionProblem||next.lastError||((next.marketPhase==='closed'?'当前休市。':next.marketPhase==='break'?'午间休市。':'')+next.notice);$('message').dataset.error=String(!!(actionProblem||next.lastError));
  $('history').textContent=next.history?`预热截止 ${next.history.asOf}，目标交易日 ${next.history.sessionDate}；每股250根，历史仅用于指标预热。`:'等待准备；需要最近完整交易日的滚动前复权历史。';
  $('model').textContent=next.model;
  if(!available)return;
  for(const [id,value]of [['equity',a.total],['available',a.availableCash],['market-value',a.mv],['pnl',a.pnl]])$(id).textContent=money(value);
  $('account').textContent=`${next.strategies.find(s=>s.id===next.config?.strategyId)?.name||''} · 独立账户 ${a.id} · ${next.running?'正在接收行情':'自动策略暂停'} · 账本核对${a.integrity.ok?'通过':'异常'} · 源报价最多允许15秒延迟`;
  $('quotes').innerHTML=table(['代码','名称','最新价','源时间','行情状态'],a.quotes.map(q=>[q.code,q.name,money(q.last),clock(q.sourceTime),q.problem||'双源报价有效']));
  $('positions').innerHTML=table(['代码','持仓','T+1可卖','市值'],a.positions.filter(p=>p.qty).map(p=>[p.code,p.qty,p.sellable,money(p.marketValue)]));
  $('orders').innerHTML=table(['时间','代码','方向','委托股数','已成','状态'],a.orders.slice(0,60).map(o=>[clock(o.submittedAt),o.code,o.side==='buy'?'买入':'卖出',o.qty,o.filled,o.status]));
  $('trades').innerHTML=table(['时间','代码','方向','股数','价格','费用'],a.trades.slice(-60).reverse().map(t=>[clock(t.time||t.sourceTime),t.code,t.side==='buy'?'买入':'卖出',t.qty,money(t.price),money(t.fees.total)]));
  const e=next.lastEvaluation;$('evaluation').innerHTML=e?`<p>${esc(clock(e.at))} · 入选：${esc(e.selectedCodes.join('、')||'空仓')} · 新委托 ${e.submitted.length} 笔</p>${e.blocked.length?`<p>受约束：${e.blocked.map(b=>esc(b.code+' '+b.reason)).join('；')}</p>`:''}<p>信号输入哈希：<code>${esc(e.inputHash)}</code></p>${table(['代码','组合分数'],e.rankedCandidates.slice(0,15).map(r=>[r.code,r.score.toFixed(6)]))}`:'等待新鲜报价和完整预热数据。';
  $('events').innerHTML=next.events.slice(-35).reverse().map(e=>`<li>${esc(clock(e.at))} · ${esc(e.message)}</li>`).join('');
}
async function refresh(){if(polling)return;polling=true;try{render(await request('status'));}catch(error){$('message').textContent='状态读取失败：'+error.message;$('message').dataset.error='true';}finally{polling=false;}}
async function mutate(route,body){if(busy)return;busy=true;actionProblem=null;if(state)render(state);try{const next=await request(route,body);render(next.state||next);}catch(error){actionProblem=error.message;}finally{busy=false;if(state)render(state);}}
$('live-form').addEventListener('submit',event=>{event.preventDefault();const config={strategyId:$('strategy').value,codes:$('codes').value.split(/[\s,，、;；]+/).filter(Boolean),initialCash:$('cash').valueAsNumber,selectionCount:$('selection').valueAsNumber,targetExposure:$('exposure').valueAsNumber/100,maxSingleWeight:$('weight').valueAsNumber/100,evaluationSeconds:$('interval').valueAsNumber},signature=JSON.stringify(config);if(setupAttempt?.signature!==signature)setupAttempt={signature,request_id:'setup-'+crypto.randomUUID()};mutate('setup',{...config,request_id:setupAttempt.request_id});});
const accountBody=()=>({account_id:state.account.id,expected_revision:state.account.revision});
$('start').addEventListener('click',()=>mutate('start',accountBody()));$('pause').addEventListener('click',()=>mutate('pause',{}));$('once').addEventListener('click',()=>mutate('once',accountBody()));
$('export').addEventListener('click',async()=>{try{const report=await request('export'),url=URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:'application/json'})),a=document.createElement('a');a.href=url;a.download='mquant-live-paper-'+state.account.id+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}catch(error){$('message').textContent=error.message;}});
await refresh();setInterval(refresh,3000);
