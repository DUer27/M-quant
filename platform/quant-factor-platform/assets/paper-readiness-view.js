const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export function renderPaperReadiness(node,value){
  if(!value){node.innerHTML='<p>选择冻结区间后检查数据依赖；只读取本机数据。</p>';return;}
  const c=value.coverage,labels={passed:'通过',blocked:'阻断',pending:'待冻结'};
  node.innerHTML=`<p class="pir-result" data-ready="${value.canFreeze}"><strong>${value.canFreeze?'依赖核验通过，可冻结':'当前区间不能冻结'}</strong><span>${esc(value.requestedRange.start)}—${esc(value.requestedRange.end)}</span></p>`+
    (value.availableRange?`<p>已审计可选范围：${esc(value.availableRange.start)}—${esc(value.availableRange.end)} · 沪深300</p>`:'')+
    (value.publication?`<p>行情发布目标 ${esc(value.publication.target)} · 历史已发布 ${value.publication.published.toLocaleString('zh-CN')}只；本区间检查 ${c.checkedStocks}/${c.stocks}只、${c.sessions}个交易日。</p>`:'')+
    `<details><summary>查看核验项目（${value.checks.length}项）</summary><ul class="pir-checks">${value.checks.map(row=>`<li data-state="${esc(row.state)}"><strong>${esc(labels[row.state]||row.state)} · ${esc(row.label)}</strong><span>${esc(row.message)}</span></li>`).join('')}</ul></details>`+
    (value.blockerCount?`<details class="pir-gaps" open><summary>缺口明细（${value.blockerCount}项${value.blockerCount>value.blockers.length?'，展示前'+value.blockers.length+'项':''}）</summary><ul>${value.blockers.map(row=>`<li>${row.stock?'<strong>'+esc(row.stock)+(row.date?' · '+esc(row.date):'')+'</strong> ':''}${esc(row.message)}</li>`).join('')}</ul></details>`:'')+
    `<p>${esc(value.boundary)}</p><p class="pir-time">检查时间：${esc(new Date(value.checkedAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}))}（北京时间）；冻结时重新核验。</p>`;
}
