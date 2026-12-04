const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const list = value => Array.isArray(value) ? value : [];
const finite = value => typeof value === 'number' && Number.isFinite(value);
const count = value => finite(value) ? value.toLocaleString('zh-CN', { maximumFractionDigits: 0 }) : '—';
const percent = value => finite(value) ? `${(value * 100).toFixed(2)}%` : '—';
const money = value => finite(value) ? `¥${value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—';
const badge = (text, tone = 'neutral') => `<span class="fa-result-badge" data-tone="${tone}">${esc(text)}</span>`;
const card = (label, value, note, tone = 'neutral') => `<article class="fa-result-kpi" data-tone="${tone}"><span class="fa-result-kpi-label">${esc(label)}</span><strong class="fa-result-kpi-value">${esc(value)}</strong><span class="fa-result-kpi-note">${esc(note)}</span></article>`;

function trialSummary(wrapper = {}, hasResearchSnapshot = false) {
  const report = wrapper.report;
  if (!report) return { text: '参数试验：尚无可用记录', rejected: false, selected: false };
  if (hasResearchSnapshot) return { text: '旧缓存参数试验 · 历史记录', rejected: false, selected: false };
  if (wrapper.stale) return { text: '参数试验已过期，请重新验证', rejected: false, selected: false };
  const candidates = list(report.candidates), total = report.protocol?.candidateCount;
  const complete = candidates.length > 0 && candidates.length === total && candidates.every(c => typeof c.development?.eligible === 'boolean');
  if (!complete) return { text: `参数试验：已记录${count(candidates.length)} / ${count(total)}组，资格待核对`, rejected: false, selected: false };
  const passed = candidates.filter(c => c.development.eligible).length;
  const split = report.split || {};
  const period = [split.evaluationStart, split.developmentEnd].filter(Boolean).join(' 至 ');
  return {
    text: `参数探索 ${count(passed)} / ${count(total)} 达标 · 开发段${period ? ` ${period}` : '（区间待核对）'}`,
    rejected: passed === 0 && report.selection?.status === 'no_eligible_candidate',
    selected: passed > 0 && report.selection?.status === 'selected',
    applied: report.applied === true,
  };
}

export function renderActivitySummary(state = {}) {
  const report = state.report;
  if (!report) return '<section class="fa-result-summary" data-tone="neutral" aria-label="本轮结论"><div class="fa-result-heading"><p class="fa-result-eyebrow">本轮结论</p><h3 class="fa-result-title">等待研究结果</h3><p class="fa-result-description">读取已保存报告后，在这里查看结论、关键数据和验证状态。</p></div></section>';
  const simulation = report.simulation || {}, group = list(simulation.groups).find(value => value.id === 'D');
  const metrics = group?.metrics || {}, evidence = group?.strategyEvidence || {}, history = evidence.historicalSuccess || {};
  const verified = Boolean(group && report.status === 'ok' && group.status === 'ok' && group.ledgerComplete === true && metrics.valuationComplete === true
    && ['paused', 'active', 'inactive', 'cash_only'].includes(evidence.status) && finite(metrics.totalReturn) && finite(metrics.maxDrawdown));
  const budget = finite(simulation.riskBudget) && simulation.riskBudget > 0 ? simulation.riskBudget : null;
  const paused = Boolean(verified && (group.requiresReview || metrics.riskBudgetBreached || evidence.paused || evidence.status === 'paused'
    || evidence.observedRiskBudgetBreached || budget !== null && metrics.maxDrawdown >= budget));
  const trials = trialSummary(state.parameterTrials || {}, Boolean(report.marketData));
  let title = '研究结果可读，仍需继续验证', description = '查看扣费收益、风险和有效样本；未来成功概率尚不能可靠估计。', tone = 'neutral';
  if (!group) { title = 'D组结果缺失，暂不作结论'; description = '请重新运行完整研究；此处不会借用其他对照组的数据。'; tone = 'warning'; }
  else if (!verified) { title = '数据待核验，暂不作策略判断'; description = '策略账本、估值或证据不完整，关键数值暂不发布。'; tone = 'warning'; }
  else if (paused) { title = trials.rejected ? '本轮未通过，保留原参数' : '策略处于风险暂停状态'; description = 'D组已触及风险预算，处于暂停；未来成功概率尚未校准。'; tone = 'danger'; }
  else if (trials.rejected) { title = '参数试验未找到合格候选'; description = '本轮保留原参数，具体淘汰原因见参数比较。'; tone = 'warning'; }
  else if (trials.selected) { title = trials.applied ? '候选已应用，仍需继续验证' : '候选待复核，尚未应用'; description = '开发段通过门槛后，还需结合末段复核和新的向前样本判断。'; tone = 'warning'; }
  if (state.dirty || state.revisionConflict || state.editorError) {
    title = state.revisionConflict ? '参数版本有变化，请先核对' : '草稿未保存，尚未参与计算';
    description = '下方数字仍对应报告中的已保存参数，当前编辑内容尚无新结论。'; tone = 'warning';
  }
  if (state.stale) { title = '报告已过期，请先重新运行'; description = '下方仅展示旧快照数据，不能作为当前参数的结论。'; tone = 'warning'; }
  const period = [simulation.evaluationStart, simulation.evaluationEnd].filter(Boolean).join(' 至 ');
  const drawdownNote = verified && budget !== null
    ? `预算 ${percent(budget)}${metrics.maxDrawdown > budget ? `，超出${((metrics.maxDrawdown - budget) * 100).toFixed(2)}个百分点` : metrics.maxDrawdown === budget ? '，已触及预算' : '，当前快照未触及预算'}`
    : '风险预算或净值待核对';
  const sampleNote = verified ? `${count(history.cashOnlyBlocks)}个全现金区间单列，未来成功概率尚不能可靠估计` : '等待完整账本与策略证据';
  const badges = [badge(state.stale ? '旧快照' : state.dirty ? '已保存参数快照' : '研究模拟'),
    badge(!verified ? '数据待核验' : paused ? '风险暂停' : '待验证', paused ? 'danger' : 'warning'), badge('成功概率未校准', 'warning')];
  return `<section class="fa-result-summary" data-tone="${tone}" aria-label="本轮结论"><div class="fa-result-heading"><div><p class="fa-result-eyebrow">本轮结论 · D组动态策略</p><h3 class="fa-result-title">${esc(title)}</h3><p class="fa-result-description">${esc(description)}</p></div><div class="fa-result-badges">${badges.join('')}</div></div>
    <p class="fa-result-context">${state.stale ? '旧快照 · ' : ''}D组完整回放：${esc(period || '区间待确认')} · 报告时点 ${esc(report.asOf || '—')}</p>
    <div class="fa-result-kpis">${[
      card('扣费净收益', verified ? percent(metrics.totalReturn) : '—', verified ? `期末净值 ${money(metrics.finalNav)} · 初始 ${money(metrics.initialCapital)}` : '账本核验通过后展示', verified && metrics.totalReturn < 0 ? 'danger' : 'neutral'),
      card('最大回撤', verified ? percent(metrics.maxDrawdown) : '—', drawdownNote, paused ? 'danger' : 'neutral'),
      card('持仓或成交日 / 回放日', verified ? `${count(evidence.activeDays)} / ${count(evidence.observations)}` : '—', verified ? `当前仓位 ${percent(evidence.currentExposure)}` : '不以全现金天数充当活跃证据'),
      card('有效10日样本 / 最低门槛', verified ? `${count(history.activeBlocks)} / ${count(history.minActiveBlocks)}` : '—', sampleNote, 'warning'),
    ].join('')}</div>
    <div class="fa-result-footer"><span class="fa-result-trial-status">${esc(trials.text)}</span><div class="fa-result-links"><button type="button" data-fa-jump="trials">查看参数比较</button><button type="button" data-fa-jump="report">查看完整证据</button><button type="button" data-fa-jump="model">查看评价公式</button></div></div></section>`;
}
