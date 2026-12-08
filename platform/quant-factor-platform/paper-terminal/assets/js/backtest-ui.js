import {mountBacktestStocks} from './backtest-stocks.js?v=20261208';
import {renderPaperReadiness} from '/assets/paper-readiness-view.js?v=20261208-range';
const $=id=>document.getElementById(id);
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const num=value=>Number.isFinite(value)?value.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2}):'—';
const states={preparing:'独立重算中',executing:'当日执行中',ready:'可逐日推进',completed:'区间已结束',failed:'准备失败',interrupted:'等待手动恢复',blocked:'执行版本不兼容'};
const query=new URLSearchParams(location.search);
let mode=query.get('mode')==='step'?'step':'history';
$('execution-mode').value=mode;
let catalog=null,current=null,busy=false,tab='fills',timer=null,pollErrors=0,requestId=null,requestReference=null;
let inputCheckRevision=0;
async function checkInputReadiness(){
  const revision=++inputCheckRevision,ref=catalog?.references.find(row=>row.runId===$('reference').value);
  const params=new URLSearchParams(ref?{start:ref.period.start,end:ref.period.end,strategyId:ref.strategyId,universeId:'csi300'}:{});
  $('input-readiness-check').disabled=true;$('input-readiness').textContent='正在检查同源行情与审计依赖…';
  try{
    const response=await fetch('/strategy-backtest-api/paper-inputs/readiness?'+params,{cache:'no-store',signal:AbortSignal.timeout(30000)});
    const value=await response.json();if(revision!==inputCheckRevision)return;
    if(!response.ok)throw Error(value.error||'数据依赖读取失败');renderPaperReadiness($('input-readiness'),value);
  }catch(error){if(revision===inputCheckRevision)$('input-readiness').textContent='数据依赖检查失败：'+error.message;}
  finally{if(revision===inputCheckRevision)$('input-readiness-check').disabled=false;}
}
async function api(path,body){
  const requestedMode=mode,response=await fetch('/paper/api/'+(mode==='step'?'backtest-step/':'backtest/')+path,{method:body?'POST':'GET',headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(120000)});
  if(response.status===401)throw Error('登录已失效，请重新登录后刷新此页');
  const data=await response.json();if(requestedMode!==mode)throw Error('执行方式已切换，忽略旧响应');if(!response.ok||data.error&&!data.id)throw Error(data.error||'读取失败（'+response.status+'）');return data;
}
function notice(message,error=false){$('notice').textContent=message;$('notice').className=error?'bad':'';}
const stockCard=mountBacktestStocks({node:$,request:api});
function locks(){
  const ref=catalog?.references.find(row=>row.runId===$('reference').value);
  $('create').disabled=busy||!ref?.available||(ref.dataSource==='paper-daily'?!ref.snapshotAvailable:!catalog?.core.available||ref.snapshotId!==catalog.core.snapshotId)||!!catalog.activeAccountId;
  $('create').title=ref?.reason||'使用归档配置独立执行；不修改原回测与旧模拟账户';
  $('advance').disabled=busy||(mode==='step'?!current?.canAdvance:current?.status!=='ready');$('export').disabled=busy||!current?.frame;
  $('create').textContent=mode==='step'?'创建逐日执行账户':'创建独立日K模拟账户';$('advance').textContent=mode==='step'?(current?.pending?'从检查点恢复下一日':'执行下一交易日'):'推进下一交易日';
  $('execution-mode').disabled=busy||['preparing','executing'].includes(current?.status);
  $('execution-badge').textContent=mode==='step'?'逐日执行 · 固定档案':'历史策略回放';
  $('execution-help').textContent=mode==='step'?'每次实际执行一个交易日并保存检查点。重启后手动恢复；仅接受模拟盘数据档案回测，暂不接续新的日更版本。':'历史回放预先独立重算，随后逐日查看；与逐日执行账户分别保存。';
  $('execution-description').textContent=(mode==='step'?'后台仅执行紧接检查点的一个交易日，完整提交后才显示。恢复沿用原数据、配置、规则及代码身份。':'后台使用固定快照独立重算，前台按交易日揭示。')+'收盘生成信号，下一交易日开盘代理成交；遵守原费用、T+1、板块交易单位和公司行动规则。';
  $('refresh').disabled=busy;$('accounts').disabled=busy;$('reference').disabled=busy;
}
const table=(headers,rows)=>rows.length?`<table><thead><tr>${headers.map(value=>`<th>${esc(value)}</th>`).join('')}</tr></thead><tbody>${rows.map(row=>`<tr>${row.map(value=>`<td>${esc(value)}</td>`).join('')}</tr>`).join('')}</tbody></table>`:'<p class="empty">截至当前模拟日暂无记录。</p>';
function records(){
  const frame=current?.frame;if(!frame){$('records').innerHTML='<p class="empty">记录随交易日推进显示。</p>';return;}
  if(tab==='fills')$('records').innerHTML=frame.fills.length?'<table><thead><tr>'+['成交日 / 股票','方向','股数','成交价','费用 / 元'].map(text=>'<th>'+text+'</th>').join('')+'</tr></thead><tbody>'+[...frame.fills].reverse().map(row=>`<tr><td><button type="button" class="tp-link" data-backtest-fill="${esc(row.id)}">${esc(row.date+' / '+row.code+' '+row.name)}</button></td><td>${row.side==='buy'?'买入':'卖出'}</td><td>${row.quantity}</td><td>${num(row.price)}</td><td>${num(row.accountingFees)}</td></tr>`).join('')+'</tbody></table>':'<p class="empty">截至当前模拟日暂无成交。</p>';
  else if(tab==='orders')$('records').innerHTML=table(['信号日 / 股票','方向','委托 / 已成','状态','说明'],[...frame.orders].reverse().map(row=>[row.signalDate+' / '+row.code,row.side==='buy'?'买入':'卖出',row.quantity+' / '+row.filledQuantity,({submitted:'已提交',partial:'部分成交',filled:'已成交',cancelled:'已撤销',expired:'已到期'})[row.status]||row.status,row.reason||'等待下一交易日']));
  else $('records').innerHTML=[...frame.events].reverse().map(row=>`<div class="log"><span class="muted">${esc(row.date)}</span> ${esc(row.message)}</div>`).join('');
}
function curve(rows){
  if(!rows?.length){$('curve').replaceChildren();return;}
  const vals=rows.map(row=>row.nav),low=Math.min(1,...vals),high=Math.max(1,...vals),spread=Math.max(high-low,.002);
  const width=Math.max(240,$('curve').clientWidth||620),left=48,right=width-12;
  $('curve').setAttribute('viewBox',`0 0 ${width} 145`);
  const x=i=>left+i*(right-left)/Math.max(rows.length-1,1),y=value=>111-(value-low)*85/spread;
  $('curve').innerHTML=`<title>截至${esc(rows.at(-1).date)}的净值</title>${[low,low+spread/2,low+spread].map(v=>`<line x1="${left}" x2="${right}" y1="${y(v)}" y2="${y(v)}" stroke="#2b384b"/><text x="${left-8}" y="${y(v)+4}" text-anchor="end" fill="#9eadc3" font-size="11">${v.toFixed(3)}</text>`).join('')}<polyline points="${vals.map((v,i)=>x(i)+','+y(v)).join(' ')}" stroke="#73b7ff" fill="none" stroke-width="2"/><circle cx="${x(vals.length-1)}" cy="${y(vals.at(-1))}" r="3" fill="#73b7ff"/><text x="${left}" y="136" fill="#9eadc3" font-size="11">${esc(rows[0].date)}</text><text x="${right}" y="136" text-anchor="end" fill="#9eadc3" font-size="11">${esc(rows.at(-1).date)}</text>`;
}
function render(value){
  current=value;const url=new URL(location.href);url.searchParams.set('mode',mode);url.searchParams.delete(mode==='step'?'account':'stepAccount');url.searchParams.set(mode==='step'?'stepAccount':'account',value.id);history.replaceState(null,'',url);$('account-state').textContent=states[value.status]||value.status;
  query.set(mode==='step'?'stepAccount':'account',value.id);
  $('strategy-name').textContent=value.strategyName;$('current-date').textContent=value.currentDate||(mode==='step'?'尚未执行 · 下一日 '+value.nextDate:'正在准备逐日状态');
  if(mode==='step')$('source-state').textContent=`绑定档案 ${value.config.period.start}—${value.config.period.end} · ${value.totalDays}个交易日 · ${value.snapshotId.slice(0,12)}`;
  $('checkpoint-state').hidden=mode!=='step';$('checkpoint-state').textContent=mode==='step'?(value.checkpoint?'已提交检查点：'+value.checkpoint.date+' · 版本 '+value.checkpoint.revision+'\nSHA '+value.checkpoint.sha256:'尚无检查点，点击执行首个交易日。')+(value.pending?'\n存在待确认操作；恢复沿用原请求，不会重复成交。':''):'';
  $('progress-text').textContent=(value.frame?value.cursor+1:0)+' / '+value.totalDays+' 交易日';
  $('progress').max=value.totalDays||1;$('progress').value=value.frame?value.cursor+1:0;
  const frame=value.frame;
  for(const id of ['equity','cash','market-value','return'])$(id).textContent='—';
  $('holdings').innerHTML='<p class="empty">独立执行准备完成后显示。</p>';$('comparison').innerHTML='<p class="empty">等待独立执行结果。</p>';
  $('signal').textContent='当前没有已揭示的信号。';$('fee-summary').textContent='';$('comparison-state').textContent='待核查';$('receivable').textContent='应收红利 —';
  $('binding').textContent='账户 '+value.id+'\n快照 '+value.snapshotId+'\n参考回测 '+value.referenceRunId;
  $('config').textContent=value.config?JSON.stringify(value.config,null,2):'准备完成后显示固定配置。';
  if(frame){
    const account=frame.account,cmp=value.comparison;
    $('equity').textContent=num(account.equity);$('cash').textContent=num(account.cash);$('market-value').textContent=num(account.marketValue);$('return').textContent=((account.nav-1)*100).toFixed(2)+'%';
    $('receivable').textContent='应收红利 ¥'+num(account.dividendsReceivable)+' · 持仓 '+account.holdings.length+' 只 · 账户日终对账差额 ¥'+num(account.balanceVariance);
    $('holdings').innerHTML=table(['股票','持有 / 可卖','估值价','市值 / 元'],account.holdings.map(row=>[row.code+' '+row.name,row.quantity+' / '+row.sellable,num(row.price)+(row.stale?'（停牌估值）':''),num(row.marketValue)]));
    const signal=frame.signals.at(-1);$('signal').textContent=signal?`最近信号 ${signal.date} · 入选 ${signal.selectedCodes.length} 只 · 当日收盘后可见`:'当日没有调仓信号。';
    const labels={cash:'现金',equity:'总资产',holdings:'持仓明细',fees:'交易费用',fills:'逐笔成交',signals:'策略信号'};
    $('comparison').innerHTML='<div class="check-grid">'+Object.entries(cmp.checks).map(([key,ok])=>`<article class="check"><span class="muted">${labels[key]}</span><strong class="${ok?'good':'bad'}">${ok?'一致':'有差异'}</strong></article>`).join('')+'</div>'+`<p>已核查 ${cmp.checkedDays} 个交易日 · 差异日 ${cmp.mismatchedDays} 个</p><p class="muted">当日现金差额 ¥${num(cmp.cashDelta)} · 总资产差额 ¥${num(cmp.equityDelta)}</p>`;
    $('comparison-state').textContent=cmp.mismatchedDays?'发现差异':'截至当日一致';$('comparison-state').className='tag '+(cmp.mismatchedDays?'bad':'good');
    $('fee-summary').textContent=`累计佣金 ¥${num(cmp.fees.commission)} · 印花税 ¥${num(cmp.fees.stampDuty)} · 过户费 ¥${num(cmp.fees.transferFee)}。滑点影响 ¥${num(cmp.fees.slippageImpact)}，已计入成交价。`;
    $('binding').textContent+='\n配置 '+value.configHash+'\n规则 '+value.binding.rulesHash+'\n引擎 '+value.binding.engineVersion;
  }
  records();curve(value.daily);stockCard.update(value);locks();
  if(value.error)notice(value.error,true);
  schedule();
}
function schedule(){clearTimeout(timer);if(['preparing','executing'].includes(current?.status))timer=setTimeout(poll,1000);}
async function poll(){
  if(busy){schedule();return;}const id=current?.id;if(!id)return;
  busy=true;locks();
  try{const value=await api('state?id='+encodeURIComponent(id));if(current?.id!==id)return;pollErrors=0;render(value);if(!['preparing','executing'].includes(value.status)){if(catalog)catalog.activeAccountId=null;await loadCatalog(id);notice(value.error||(mode==='step'?'当日执行已提交，检查点已保存。':'独立执行已完成，可从第一个交易日开始查看。'),!!value.error);}}
  catch(error){if(current?.id!==id)return;pollErrors++;notice(error.message+(pollErrors>=3?'；自动读取已停止，可点击刷新。':''),true);if(pollErrors<3)schedule();}
  finally{busy=false;locks();}
}
async function loadCatalog(preferred=current?.id||query.get(mode==='step'?'stepAccount':'account')){
  const data=await api('readiness'),oldRef=$('reference').value||query.get('reference');catalog=data;
  $('source-state').textContent=mode==='step'&&current?`绑定档案 ${current.config.period.start}—${current.config.period.end} · ${current.totalDays}个交易日 · ${current.snapshotId.slice(0,12)}`:data.core.available?`审计覆盖 ${data.core.stocks}只股票 · ${data.core.period.start}—${data.core.period.end} · 文件校验通过`:data.core.message;
  $('annual-state').textContent='年度数据：'+data.annual.message;
  $('reference').innerHTML='<option value="">选择成功的回测记录</option>'+data.references.map(row=>`<option value="${esc(row.runId)}" ${!row.available||(row.dataSource==='paper-daily'?!row.snapshotAvailable:row.snapshotId!==data.core.snapshotId)?'disabled':''}>${esc(row.name)}${row.dataSource==='paper-daily'?'（模拟盘日K输入）':''} · ${esc(row.period.start)}—${esc(row.period.end)} · ¥${num(row.initialCash)} · ${esc(row.runId.slice(0,8))}${row.reason?'（'+esc(row.reason)+'）':''}${row.available&&row.dataSource!=='paper-daily'&&row.snapshotId!==data.core.snapshotId?'（快照未部署）':''}</option>`).join('');
  if(data.references.some(row=>row.runId===oldRef))$('reference').value=oldRef;
  $('accounts').innerHTML='<option value="">选择已保存的联动账户</option>'+data.accounts.map(row=>`<option value="${esc(row.id)}">${esc(row.strategyName)} · ${esc(row.currentDate||states[row.status])} · ${esc(row.id.slice(0,8))}</option>`).join('');
  if(data.accounts.some(row=>row.id===preferred))$('accounts').value=preferred;
  locks();return data;
}
async function action(fn){if(busy)return;busy=true;locks();try{await fn();}catch(error){notice(error.message,true);}finally{busy=false;locks();schedule();}}
$('reference').addEventListener('change',()=>{requestId=null;inputCheckRevision++;$('input-readiness-check').disabled=false;renderPaperReadiness($('input-readiness'),null);locks();});
$('input-readiness-check').addEventListener('click',checkInputReadiness);
$('accounts').addEventListener('change',()=>{const id=$('accounts').value;if(!id)return;action(async()=>{try{render(await api('state?id='+encodeURIComponent(id)));notice('已读取账户，只显示截至模拟日期的记录。');}catch(error){$('accounts').value=current?.id||'';throw error;}});});
$('create').addEventListener('click',()=>action(async()=>{
  const ref=$('reference').value;if(!ref)return;if(requestReference!==ref){requestId=null;requestReference=ref;}requestId??=crypto.randomUUID();
  notice('正在固定数据与配置…');const value=await api('begin',{referenceRunId:ref,requestId});render(value);await loadCatalog(value.id);notice(value.error||(mode==='step'?'逐日执行账户已创建，尚未执行交易日。':'独立账户已创建，正在准备逐日状态。'),!!value.error);
}));
$('advance').addEventListener('click',()=>action(async()=>{
  const id=current.id,revision=current.revision,body={id,expectedRevision:revision};
  if(mode==='step'){
    let remembered=null;try{remembered=JSON.parse(localStorage.getItem('mquant.paper.step.request.v1')||'null');}catch{}
    body.requestId=current.pending?.requestId||(remembered?.id===id&&remembered.expectedRevision===revision?remembered.requestId:crypto.randomUUID());
    localStorage.setItem('mquant.paper.step.request.v1',JSON.stringify(body));
  }
  const value=await api('advance',body);render(value);
  notice(value.status==='completed'?'已到快照最后交易日；截至当日的对照已完成。':mode==='step'?'正在实际执行下一交易日；完成后原子保存检查点。':'已推进至 '+value.currentDate+'；成交与账户已更新。');
}));
$('refresh').addEventListener('click',()=>action(async()=>{const data=await loadCatalog();if(current)render(await api('state?id='+current.id));else if(data.accounts.length){const id=query.get(mode==='step'?'stepAccount':'account')||data.accounts[0].id;$('accounts').value=id;render(await api('state?id='+id));}notice(current?.error||'数据与账户状态已刷新。',!!current?.error);}));
$('export').addEventListener('click',()=>action(async()=>{const data=await api('export?id='+current.id),url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'})),a=document.createElement('a');a.href=url;a.download='paper-daily-'+data.id+'-'+data.currentDate+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);notice('已导出截至 '+data.currentDate+' 的记录。');}));
document.querySelectorAll('[data-tab]').forEach(button=>button.addEventListener('click',()=>{tab=button.dataset.tab;document.querySelectorAll('[data-tab]').forEach(item=>item.setAttribute('aria-pressed',String(item===button)));records();}));
$('records').addEventListener('click',event=>{const button=event.target.closest('[data-backtest-fill]');if(button)stockCard.focusFill(button.dataset.backtestFill);});
window.addEventListener('resize',()=>curve(current?.daily));
async function initialize(){const data=await loadCatalog();const id=query.get(mode==='step'?'stepAccount':'account')||data.accounts[0]?.id;if(id){$('accounts').value=id;render(await api('state?id='+encodeURIComponent(id)));}const selected=data.references.find(row=>row.runId===$('reference').value);notice(selected?.reason||(mode==='step'?'选择模拟盘数据档案的成功回测，创建独立逐日执行账户。':data.core.available?'数据检测完成。选择成功回测后，可创建独立日K模拟账户。':data.core.message),!!selected?.reason||!data.core.available);}
$('execution-mode').addEventListener('change',()=>action(async()=>{
  mode=$('execution-mode').value;clearTimeout(timer);current=null;catalog=null;requestId=null;requestReference=null;pollErrors=0;inputCheckRevision++;stockCard.update(null);
  const url=new URL(location.href);url.searchParams.set('mode',mode);history.replaceState(null,'',url);renderPaperReadiness($('input-readiness'),null);$('input-readiness-check').disabled=false;
  $('holdings').innerHTML='<p class="empty">选择账户后查看持仓。</p>';$('records').innerHTML='<p class="empty">记录随交易日执行显示。</p>';$('comparison').innerHTML='<p class="empty">选择账户后查看对照。</p>';
  for(const id of ['equity','cash','market-value','return'])$(id).textContent='—';$('current-date').textContent='尚未选择账户';$('progress').value=0;$('progress-text').textContent='0 / 0 交易日';$('checkpoint-state').hidden=true;curve([]);
  $('binding').textContent='选择账户后显示固定身份。';$('config').textContent='尚未选择账户';$('fee-summary').textContent='';$('signal').textContent='尚无信号。';$('receivable').textContent='应收红利 —';$('strategy-name').textContent='—';$('account-state').textContent='未选择';$('comparison-state').textContent='待核查';
  await initialize();
}));
await action(initialize);
