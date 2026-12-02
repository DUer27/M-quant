const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const list = value => Array.isArray(value) ? value : [];
const valid = value => typeof value === 'number' && Number.isFinite(value);
const num = value => valid(value) ? value.toLocaleString('zh-CN', { maximumFractionDigits: 0 }) : '—';
const pct = value => valid(value) ? `${(value * 100).toFixed(2)}%` : '—';
const notes = values => list(values).length ? `<ul class="fa-notes">${values.map(v => `<li>${esc(v)}</li>`).join('')}</ul>` : '';
const table = (head, rows, caption) => `<div class="fa-table-wrap"><table><caption>${esc(caption)}</caption><thead><tr>${head.map(v => `<th scope="col">${esc(v)}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(v => `<td>${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;

export function renderStrategyEvidence(groups = []) {
  let html = '<section data-fa-strategy-evidence><h3>策略活性与成功证据</h3><p class="fa-help">预期收益不等于盈利概率，因子IC也不等于组合胜率。本区评价当前四组研究策略，把“是否在交易”“扣费后是否存在正向证据”和“未来成功概率”分开。下式定义10日成功：净收益大于0，且该段内最大回撤不超过10%。从模拟首日起固定切成不重叠区间，全现金区间单列。</p>';
  html += '<div class="rm-equation-display"><math xmlns="http://www.w3.org/1998/Math/MathML" display="block" aria-label="十日历史成功频率等于有风险暴露的成功区间数除以有风险暴露的完整区间数"><mrow><msub><mi>S</mi><mi>b</mi></msub><mo>=</mo><mn>1</mn><mo>{</mo><msub><mi>G</mi><mi>b</mi></msub><mo>&gt;</mo><mn>0</mn><mo>,</mo><msub><mi>DD</mi><mi>b</mi></msub><mo>≤</mo><mn>10%</mn><mo>}</mo><mo>,</mo><msub><mover><mi>p</mi><mo>ˆ</mo></mover><mi>hist,active</mi></msub><mo>=</mo><mfrac><mtext>有暴露且成功的完整区间数</mtext><mtext>有暴露的完整区间数</mtext></mfrac></mrow></math></div>';
  html += '<p class="fa-help">G 为该区间按账本净值计算的扣费收益，DD 为含区间起始净值的路径回撤。至少20个有暴露的完整区间才展示历史频率及假设性区间；它们没有经过未来概率校准。</p>';
  html += '<div class="rm-equation-display"><math xmlns="http://www.w3.org/1998/Math/MathML" display="block" aria-label="未来十日成功概率的待估计目标"><mrow><msub><mi>p</mi><mi>t</mi></msub><mo>=</mo><mi mathvariant="normal">P</mi><mo>(</mo><msub><mi>G</mi><mi>t,t+10</mi></msub><mo>&gt;</mo><mn>0</mn><mo>,</mo><msub><mi>DD</mi><mi>t,t+10</mi></msub><mo>≤</mo><mn>10%</mn><mo>∣</mo><msub><mi>ℱ</mi><mi>t</mi></msub><mo>)</mo></mrow></math></div><p class="fa-help">ℱ 为当前已经知道的信息；这一式是未来成功概率的建模目标，尚非已经拟合或校准的概率模型。当前先报告历史证据，证据不足时不输出胜率数字。</p>';
  const states = { paused: '风险暂停', active: '近期有交易或持仓', cash_only: '全程现金', inactive: '近期无交易或持仓', insufficient_data: '数据不足' };
  const evidenceStates = { positive: '正向证据（近似）', negative: '负向证据（近似）', inconclusive: '区间跨零，证据不确定', insufficient: '有效样本不足' };
  html += table(['对照组', '交易状态', '策略收益证据', '有暴露交易日 / 回放日', '当前仓位', '10日成功 / 有暴露完整区间', '全现金区间', '历史条件成功频率', '未来成功概率'], list(groups).map(group => {
    const e = group.strategyEvidence;
    if (!e) return [group.name || group.id, '请重新运行以生成策略证据', '—', '—', '—', '—', '—', '—', '尚不能可靠估计'];
    const h = e.historicalSuccess || {};
    const enough = e.status !== 'insufficient_data' && valid(h.activeBlocks) && h.activeBlocks >= Math.max(20, h.minActiveBlocks || 20);
    return [group.name || group.id, states[e.status] || e.status || '—', evidenceStates[enough ? e.evidenceState : 'insufficient'] || '有效样本不足', `${num(e.activeDays)} / ${num(e.observations)}`, pct(e.currentExposure), `${num(h.successes)} / ${num(h.activeBlocks)}`, num(h.cashOnlyBlocks), enough ? pct(h.frequency) : '有效样本不足', '尚不能可靠估计'];
  }), '历史成功频率只描述已有研究样本，不能用IC、预期收益或全现金天数换算未来胜率');
  for (const group of list(groups)) {
    const e = group.strategyEvidence; if (!e) continue;
    const verified = e.status !== 'insufficient_data';
    const r = verified ? e.recentReturnEvidence || {} : {}, h = e.historicalSuccess || {};
    const enough = verified && valid(h.activeBlocks) && h.activeBlocks >= Math.max(20, h.minActiveBlocks || 20) && valid(h.frequency);
    html += `<details class="fa-detail"><summary>${esc(group.name || group.id)} · 策略证据的样本与限制</summary>${notes(e.reasons)}${verified ? '' : '<p class="fa-help">净收益未经核验，不展示推断数值。</p>'}<p class="fa-help">按报告曲线交易日及原顺序计算；未单独验证交易所日历完整性。</p>${table(['近期10日净收益有效窗数', '净收益均值', 'HAC区间下界', 'HAC区间上界', '历史频率区间下界', '历史频率区间上界'], [[num(r.count), pct(r.mean), pct(r.ciLow), pct(r.ciHigh), enough ? pct(h.interval?.low) : '—', enough ? pct(h.interval?.high) : '—']], '收益区间保留缺期并用9阶HAC；纯现金窗口排除。历史频率区间依赖近似独立同分布假设，不能消除市场状态变化和多次试验偏差。')}</details>`;
  }
  return html + '</section>';
}

export function renderParameterTrials({ report = null, stale = false, staleReasons = [], error = '' } = {}) {
  let html = '<section data-fa-parameter-trials><h3>按固定规则比较参数</h3>';
  if (!report) return html + `<p class="fa-help">${esc(error || '尚无参数试验记录。')}</p></section>`;
  if (stale) html += '<p class="fa-notice" data-tone="warning">试验记录已过期，只能作为历史记录，不能作为当前参数建议。</p>' + notes(staleReasons);
  const protocol = report.protocol || {}, split = report.split || {}, selection = report.selection || {};
  html += `<p class="fa-help">共${esc(num(protocol.candidateCount))}组；固定因子方向、训练期、费用、10日主预测期及10%回撤预算。只用开发段选择D组参数，最后80日作末段复核。已有历史曾被查看，末段不称为全新独立测试。</p>`;
  html += `<p class="fa-help">开发截止：${esc(split.developmentEnd || '—')}；末段：${esc(split.tailStart || '—')} 至 ${esc(split.tailEnd || '—')}。</p>`;
  html += `<p class="fa-notice"${selection.status === 'selected' && !stale ? '' : ' data-tone="warning"'}>${selection.status === 'selected' ? `规则选中：${esc(selection.selectedId)}。${stale ? '请先重新验证。' : '仍须结合末段复核阅读。'}` : '没有合格候选，本轮保留原参数。'} ${esc(selection.reason || '')}</p>`;
  html += '<p class="fa-help">选择门槛：完整核账、回撤不超过预算、开发段平均仓位至少10%、至少20个有暴露或交易的交易日；通过后依次比较三段正收益数、最差分段收益、累计净收益及回撤。</p>';
  html += table(['候选', '持仓数', '减仓 / 退出阈值', '开发段净收益', '开发段最大回撤', '开发段平均仓位', '活跃日', '资格及原因'], list(report.candidates).map(c => {
    const p = c.parameters || {}, d = c.development || {};
    return [c.id, num(p.topN), `${pct(p.riskReduceAt)} / ${pct(p.riskExitAt)}`, pct(d.totalReturn), pct(d.maxDrawdown), pct(d.averageExposure), num(d.activeDays), d.eligible ? '通过开发门槛（未证明未来有效）' : list(d.rejectionReasons).join('；') || '不合格'];
  }), '保留所有9组试验；亏损、风险失败和现金占比都如实展示');
  const review = report.selectedReview;
  if (review) {
    const tail = review.tail || {};
    html += `<section><h4>选定方案的末段复核</h4>${table(['候选', '末段净收益', '末段最大回撤', '末段平均仓位', '末段活跃日'], [[review.candidateId, pct(tail.totalReturn), pct(tail.maxDrawdown), pct(tail.averageExposure), num(tail.activeDays)]], '参数已在读取末段前固定；此结果仍需新的向前验证。')}</section>`;
  }
  return html + '</section>';
}
