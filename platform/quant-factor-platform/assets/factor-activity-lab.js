import { explainFactorMath, explainSimulationMath, renderMathExplanation } from './factor-math-explanation.js?v=20261130-math-v1';
import { activityModelMath } from './factor-activity-math.js';
import { replaceMathContent } from './return-mapping-math.js';
import { renderStrategyEvidence, renderParameterTrials } from './strategy-evidence-view.js';
import { renderActivitySummary } from './factor-activity-summary.js?v=20261202-report-provenance';
import { createResearchMarketDataController, mountResearchMarketDataPanel, researchDataFacts, researchReportData } from './research-market-data.js?v=20261202-report-provenance';

const API = '/factor-activity-api';
const list = value => Array.isArray(value) ? value : [];
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const esc = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
const finite = value => typeof value === 'number' && Number.isFinite(value);

export function formatActivityNumber(value, digits = 3) {
  return finite(value) ? value.toLocaleString('zh-CN', { maximumFractionDigits: digits }) : '—';
}
const number = formatActivityNumber;
const fixed = (value, digits = 4) => finite(value) ? value.toFixed(digits) : '—';
const percent = value => finite(value) ? `${(value * 100).toFixed(2)}%` : '—';
const text = value => value === null || value === undefined || value === '' ? '—' : String(value);

export function renderActivityModelFormula(config = {}, { dirty = false } = {}) {
  return `<section class="fa-model-formula" aria-label="活性评价公式"><h3>活性评价公式</h3><p class="fa-help">${dirty ? '草稿未保存；公式中的窗口和步幅随草稿更新，报告仍对应原快照。' : '当前配置的计算规则；逐因子结果及实际数值代入见下方报告。'}</p>${activityModelMath(config)}</section>`;
}

export function parseFactorActivityDraft(base, fields) {
  const draft = clone(base);
  const numeric = (value, label, optional = false) => {
    if (optional && String(value).trim() === '') return null;
    if (String(value).trim() === '' || !Number.isFinite(Number(value))) throw new Error(`${label}需填写有效数字。`);
    return Number(value);
  };
  if (Object.hasOwn(fields, 'windows')) {
    const entries = String(fields.windows).split(/[,，\s]+/).filter(Boolean);
    if (!entries.length || entries.some(value => !/^\d+$/.test(value) || Number(value) <= 0)) throw new Error('活性窗口需填写正整数，用逗号分隔。');
    draft.windows = entries.map(Number);
  }
  for (const key of ['trainPeriods', 'holdoutPeriods', 'minCrossSection', 'minPeriods', 'maxCorrelation']) {
    if (Object.hasOwn(fields, key)) draft[key] = numeric(fields[key], { trainPeriods: '训练期数', holdoutPeriods: '留出期数', minCrossSection: '最少截面股票数', minPeriods: '最少成熟期数', maxCorrelation: '相关性上限' }[key]);
  }
  if (Object.hasOwn(fields, 'asOf')) draft.asOf = fields.asOf || null;
  draft.simulation ||= {};
  for (const key of ['initialCapital', 'topN', 'commissionRate', 'minCommission', 'sellTaxRate', 'slippageRate', 'riskBudget', 'riskReduceAt', 'riskExitAt', 'recoveryStep']) {
    if (Object.hasOwn(fields, key)) draft.simulation[key] = numeric(fields[key], key === 'initialCapital' ? '模拟资金' : '模拟参数', key === 'initialCapital');
  }
  draft.policy ||= {};
  for (const key of ['stepDown', 'stepUp', 'weakConfirmations', 'recoveryConfirmations']) {
    if (Object.hasOwn(fields, key)) draft.policy[key] = numeric(fields[key], '调权参数');
  }
  if (Array.isArray(fields.factors)) draft.factors = fields.factors.map(factor => ({ ...factor, lookback: numeric(factor.lookback, '因子回看期'), direction: numeric(factor.direction, '因子方向'), enabled: Boolean(factor.enabled) }));
  return draft;
}

export function createFactorActivityController({ fetchImpl = globalThis.fetch, onChange = () => {} } = {}) {
  const state = {
    schema: null, savedConfig: null, draft: null, revision: null, configHash: null,
    report: null, stale: false, staleReasons: [], parameterTrials: null, dirty: false, busy: false,
    revisionConflict: false, editorError: '', error: '', message: '正在读取本地参数与结果。',
  };
  const differentConfig = report => Boolean(report?.configHash && state.configHash && report.configHash !== state.configHash);
  const snapshot = () => {
    const value = clone(state);
    if (differentConfig(state.report)) {
      value.stale = true;
      if (!value.staleReasons.includes('报告参数与当前已保存参数不同')) value.staleReasons.push('报告参数与当前已保存参数不同');
    }
    return value;
  };
  const emit = () => onChange(snapshot());
  const fail = message => { state.error = message; state.message = message; emit(); return new Error(message); };
  async function request(path, options = {}) {
    const response = await fetchImpl(`${API}${path}`, { ...options, headers: { 'Content-Type': 'application/json', ...options.headers } });
    let value;
    try { value = await response.json(); } catch { throw new Error(`本地服务返回了无法读取的结果（${response.status || '未知状态'}）。`); }
    if (!response.ok) throw new Error(value.error || value.message || `请求失败（${response.status}）`);
    return value;
  }
  const applyStaleness = wrapper => {
    state.stale = Boolean(wrapper?.stale);
    state.staleReasons = list(wrapper?.staleReasons).map(String);
  };
  const applyResult = wrapper => {
    state.report = wrapper?.report ?? null;
    applyStaleness(wrapper);
  };
  const applyConfig = response => {
    state.savedConfig = clone(response.config); state.draft = clone(response.config);
    state.revision = response.revision; state.configHash = response.configHash ?? null;
    state.dirty = false; state.revisionConflict = false; state.editorError = '';
  };
  async function operation(message, action) {
    if (state.busy) throw fail('本地任务正在处理，请等待完成。');
    state.busy = true; state.error = ''; state.message = message; emit();
    try { return await action(); }
    catch (error) { state.error = error.message || String(error); state.message = state.error; throw error; }
    finally { state.busy = false; emit(); }
  }
  return {
    getState: snapshot,
    setDraft(draft, { editorError = '' } = {}) {
      if (state.busy) throw fail('正在处理参数，请等待完成后编辑。');
      state.draft = clone(draft);
      state.editorError = editorError;
      state.dirty = Boolean(editorError) || JSON.stringify(state.draft) !== JSON.stringify(state.savedConfig);
      state.error = ''; state.message = state.dirty ? '草稿未保存。请先保存参数，再运行同一版本。' : '参数与已保存版本一致。'; emit();
    },
    async refresh({ discardDraft = false } = {}) {
      return operation('正在检查本地数据与报告版本。', async () => {
        const [schema, config, wrapper, trials] = await Promise.all([request('/schema'), request('/config'), request('/result'), request('/parameter-trials').catch(error => ({ report: null, error: `参数试验记录暂不可用：${error.message}` }))]);
        state.schema = schema;
        state.parameterTrials = trials;
        if (discardDraft || !state.dirty || !state.draft) applyConfig(config);
        else state.revisionConflict = state.revision !== config.revision;
        applyResult(wrapper);
        state.message = state.revisionConflict ? '已保存参数已被其他页面修改；当前草稿保留。请先记下草稿内容，再选择是否载入已保存参数。'
          : state.dirty ? '数据与报告状态已更新，未保存草稿已保留。' : '已读取本地参数与报告状态。';
        return snapshot();
      });
    },
    async save() {
      if (state.editorError) throw fail(state.editorError);
      if (!state.draft || state.revision === null) throw fail('请先读取已保存参数。');
      if (state.revisionConflict) throw fail('参数版本已变化，当前草稿保留；请先核对其他页面的参数。');
      return operation('正在保存参数。', async () => {
        const beforeHash = state.configHash;
        const response = await request('/config', { method: 'PUT', body: JSON.stringify({ config: state.draft, revision: state.revision }) });
        applyConfig(response); state.message = `已保存参数版本 ${state.revision}。可以运行此版本。`;
        if (state.report && beforeHash !== state.configHash) { state.stale = true; state.staleReasons = ['参数已保存，报告需重新运行']; }
        return snapshot();
      });
    },
    async run({ marketData, revision = state.revision } = {}) {
      if (state.dirty) throw fail('有未保存的参数，请先保存再运行。');
      if (revision === null || revision !== state.revision || state.revisionConflict) throw fail('请先读取当前参数版本。');
      return operation('正在计算成熟标签、每周调权与研究模拟，请稍候。', async () => {
        applyResult(await request('/run', { method: 'POST', body: JSON.stringify({ revision, marketData }) }));
        const flags = simulationFlags(state.report?.simulation);
        state.message = flags.incomplete || flags.review || flags.breached ? '计算已返回；模拟数据或风险状态需要核查，请查看模拟诊断。'
          : state.report?.status === 'ok' ? '研究计算完成。请结合成熟日期、留出表现与数据限制阅读。' : '计算已返回，请查看数据门槛与不足原因。';
        return snapshot();
      });
    },
    async download() {
      if (state.dirty) throw fail('草稿未保存，请先保存并运行后下载当前报告。');
      return operation('正在核对可下载的报告。', async () => {
        if (!state.report) throw new Error('暂无可下载报告，请先运行。');
        const runId = state.report.runId;
        if (typeof runId !== 'string' || !runId) throw new Error('报告缺少快照标识，请重新运行后下载。');
        const query = `?runId=${encodeURIComponent(runId)}`;
        const verification = await request('/result' + query, { cache: 'no-store' });
        if (verification?.report?.runId !== runId) throw new Error('校验结果与当前报告快照不一致，请刷新后重试。');
        applyStaleness(verification);
        if (state.stale || state.revisionConflict || differentConfig(state.report)) throw new Error('报告已过期，请重新运行后下载。');
        const report = await request('/download' + query, { cache: 'no-store' });
        if (report?.runId !== runId) throw new Error('下载快照与已核对报告不一致，请刷新后重试。');
        state.message = '研究报告已准备下载。'; return report;
      });
    },
  };
}

function notice(message, tone = '') {
  return `<p class="fa-notice"${tone ? ` data-tone="${esc(tone)}"` : ''}>${esc(message)}</p>`;
}
function warnings(values) {
  const rows = list(values).map(value => typeof value === 'string' ? value : value?.message || value?.reason || value?.label).filter(Boolean);
  return rows.length ? `<ul class="fa-notes">${rows.map(value => `<li>${esc(value)}</li>`).join('')}</ul>` : '';
}
function keyValues(rows) {
  return `<dl class="fa-values">${rows.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(text(value))}</dd></div>`).join('')}</dl>`;
}
function table(headers, rows, caption = '') {
  return `<div class="fa-table-wrap" tabindex="0" role="region" aria-label="${esc(caption || headers.join('、'))}"><table>${caption ? `<caption>${esc(caption)}</caption>` : ''}<thead><tr>${headers.map(value => `<th scope="col">${esc(value)}</th>`).join('')}</tr></thead><tbody>${rows.length ? rows.map(row => `<tr>${row.map(value => `<td>${esc(text(value))}</td>`).join('')}</tr>`).join('') : `<tr><td colspan="${headers.length}">暂无可用记录。</td></tr>`}</tbody></table></div>`;
}
const stateNames = { active: '活跃', effective: '有效', insufficient: '证据不足', watch: '观察', weak: '衰弱', reduced: '降权', dormant: '休眠', blocked: '阻塞', recovering: '恢复中', disabled: '未启用', insufficient_data: '数据不足', eligible: '候选统计证据', candidate: '候选统计证据', ineligible: '未达训练门槛', redundant: '冗余剔除', pending: '待验证', pending_training: '训练不足' };
stateNames.rejected = '未达训练门槛';
const labelState = value => stateNames[value] || text(value);

function simulationFlags(simulation = {}) {
  const groups = list(simulation?.groups);
  return {
    incomplete: simulation?.status === 'incomplete_data' || groups.some(group => group.status === 'incomplete_data' || group.metrics?.valuationComplete === false || list(group.valuationIssues).length > 0),
    review: simulation?.requiresReview === true || groups.some(group => group.requiresReview === true || group.riskRecovery?.status === 'requires_review'),
    breached: groups.some(group => group.metrics?.riskBudgetBreached === true),
  };
}

const recoveryLabel = value => ({ requires_review: '暂停恢复，等待复核', probing: '候选小步恢复中', waiting_market_repair: '等待市场修复证据', not_triggered: '尚未触发退出恢复流程' }[value] || text(value));
const booleanLabel = value => value === true ? '是' : value === false ? '否' : '—';

function curves(groups) {
  const series = groups.map(group => ({ name: group.name || group.id, rows: list(group.curve) }));
  const values = series.flatMap(item => item.rows.filter(row => finite(row.nav)).map(row => row.nav));
  const dates = [...new Set(series.flatMap(item => item.rows.map(row => row.date).filter(Boolean)))].sort();
  if (values.length < 2 || dates.length < 2) return notice('净值曲线样本不足；缺失估值不补零。');
  const low = Math.min(...values), high = Math.max(...values), span = high - low || Math.abs(high) * 0.01 || 1;
  const dateIndex = new Map(dates.map((date, index) => [date, index]));
  const paths = series.map((item, index) => {
    let connected = false;
    const path = item.rows.map(row => {
      if (!finite(row.nav) || !dateIndex.has(row.date)) { connected = false; return ''; }
      const x = 64 + dateIndex.get(row.date) / (dates.length - 1) * 580;
      const y = 190 - (row.nav - low) / span * 160;
      const command = `${connected ? 'L' : 'M'}${x.toFixed(2)},${y.toFixed(2)}`; connected = true; return command;
    }).join(' ');
    return `<path class="fa-line fa-series-${index % 4}" d="${path}" fill="none"><title>${esc(item.name)}</title></path>`;
  }).join('');
  return `<figure class="fa-chart"><figcaption>四组净值比较（元；缺失估值留空）</figcaption><svg viewBox="0 0 680 225" role="img" aria-label="四组研究模拟净值曲线；逐日数值见下方明细"><line class="fa-axis" x1="64" y1="190" x2="644" y2="190"/><text x="4" y="36">${esc(number(high, 0))}</text><text x="4" y="190">${esc(number(low, 0))}</text>${paths}<text x="64" y="218">${esc(dates[0])}</text><text x="644" y="218" text-anchor="end">${esc(dates.at(-1))}</text></svg><div class="fa-legend">${series.map((item, index) => `<span class="fa-series-${index % 4}">● ${esc(item.name)}</span>`).join('')}</div></figure>`;
}

function simulationHtml(simulation = {}, report = {}) {
  const groups = list(simulation.groups);
  const flags = simulationFlags(simulation);
  const capitalMissing = simulation.status === 'needs_capital' || report.config?.simulation?.initialCapital === null;
  let body = '<h3>四组研究模拟</h3><p class="fa-help">比较固定基础权重、静态筛选、动态调权与风险控制；各组独立记账。因子预测证据与组合实际收益分开阅读。</p>';
  body += keyValues([['模拟口径', '复权研究单位；非严格实盘执行验证']]);
  body += notice('10% 最大回撤是设计预算，不能保证守住。调权、费用与风险阈值均为待验证候选参数。');
  if (flags.incomplete) body += notice('模拟数据不完整：存在缺失估值或不完整组别，收益与风险指标需结合估值问题明细核查。', 'warning');
  if (flags.breached) body += notice('已穿透风险预算：至少一个对照组触及或超过设计预算，请查看各组状态。', 'warning');
  if (flags.review) body += notice('需要人工复核：部分组别已暂停风险恢复，不能将本次计算返回视为风险条件通过。', 'warning');
  body += warnings(simulation.limitations);
  if (capitalMissing) return body + notice('资金待配置：填写并保存模拟资金后重新运行。净收益、资金曲线与费用账本尚不可计算。', 'warning');
  if (!groups.length) return body + notice(simulation.status === 'insufficient_data' ? '模拟样本不足，请查看数据门槛。' : '暂无研究模拟结果。');
  body += table(['对照组', '模拟状态', '估值完整', '估值缺失天数', '已穿透风险预算', '需要人工复核', '风险恢复状态'], groups.map(group => {
    const metrics = group.metrics || {};
    return [group.name || group.id, group.status === 'incomplete_data' ? '模拟数据不完整' : group.status === 'ok' ? '计算返回' : labelState(group.status), booleanLabel(metrics.valuationComplete), number(metrics.missingValuationDays, 0), booleanLabel(metrics.riskBudgetBreached), booleanLabel(group.requiresReview), recoveryLabel(group.riskRecovery?.status || metrics.recoveryStatus)];
  }), '数据与风险状态独立于因子报告的计算状态');
  body += curves(groups);
  body += table(['对照组', '期初资金（元）', '期末净值（元）', '净收益率', '最大回撤', '费用合计（元）', '换手', '现金占比'], groups.map(group => {
    const metrics = group.metrics || {};
    return [group.name || group.id, number(metrics.initialCapital, 2), number(metrics.finalNav, 2), percent(metrics.totalReturn), percent(metrics.maxDrawdown), number(metrics.totalFees, 2), number(metrics.turnover), percent(metrics.cashRatio)];
  }), '收益已按各组报告的费用假设计算；“—”表示不可用');
  body += renderStrategyEvidence(groups);
  for (const group of groups) {
    body += `<details class="fa-detail"><summary>${esc(group.name || group.id)} · 资金与成交明细</summary>${warnings(group.limitations)}`;
    body += `<details class="fa-detail"><summary>净损益、费用与账本的数学核对</summary><div class="fa-math">${renderMathExplanation(explainSimulationMath(group))}</div></details>`;
    const recovery = group.riskRecovery;
    if (recovery) {
      body += keyValues([['风险恢复状态', recoveryLabel(recovery.status)], ['退出触发日期', recovery.latchedAt], ['是否重置净值高水位', booleanLabel(recovery.highWaterReset)], ['候选恢复规则', recovery.candidateRule]]);
      const evidence = recovery.lastMarketEvidence;
      if (evidence) body += keyValues([['市场证据日期', evidence.date], ['市场证据状态', evidence.status === 'insufficient_market_data' ? '市场修复证据不足' : evidence.status === 'available' ? '市场证据可用' : evidence.status], ['完整观测期数', number(evidence.completePeriods, 0)], ['是否出现市场修复', booleanLabel(evidence.repaired)], ['市场研究指数 / 20 期均值', `${number(evidence.index)} / ${number(evidence.mean20)}`]]);
    }
    if (list(group.valuationIssues).length) body += table(['日期', '代码', '估值问题'], group.valuationIssues.map(issue => [issue.date, issue.code, ({ missing_held_close: '持仓缺少收盘价', invalid_held_value: '持仓估值无效', invalid_total_valuation: '组合总估值无效' }[issue.reason] || issue.reason)]), '估值问题明细：缺失估值不以零或旧价格代替');
    body += table(['日期', '组合净值（元）', '现金（元）', '仓位', '回撤'], list(group.curve).map(row => [row.date, number(row.nav, 2), number(row.cash, 2), percent(row.exposure), percent(row.drawdown)]), '逐日资金曲线：现金与持仓估值共同组成净值');
    body += table(['日期', '代码', '方向', '复权研究单位', '参考价格', '名义金额', '费用', '交易后现金', '原因'], list(group.ledger).map(row => [row.date, row.code, ({ buy: '买入', sell: '卖出', BUY: '买入', SELL: '卖出' }[row.side] || row.side), number(row.units, 4), number(row.price, 4), number(row.notional, 2), number(row.fee, 2), number(row.cashAfter, 2), row.reason]), '复权单位研究账本；不代表真实股数、整手或实盘可成交验证');
    body += '</details>';
  }
  return body;
}

export function renderActivityParameterTrials({ report, parameterTrials } = {}) {
  const html = renderParameterTrials(parameterTrials || {});
  return report?.marketData && parameterTrials?.report
    ? `<details class="fa-detail"><summary>查看旧缓存参数试验（历史记录）</summary>${html}</details>`
    : html;
}

export function renderFactorActivityReport({ report, stale = false, staleReasons = [], dirty = false } = {}) {
  if (!report) return notice('尚无研究报告。先保存参数，再运行成熟标签与研究模拟。');
  const data = report.data || {}, training = report.training || {}, factors = list(report.factors);
  const names = new Map(factors.map(factor => [factor.id, factor.name || factor.id]));
  const matureDates = factors.map(factor => factor.lastMaturedDate).filter(Boolean).sort();
  const labelEndDates = factors.map(factor => factor.lastMaturedLabelEndDate).filter(Boolean).sort();
  let html = stale ? notice('报告已过期：当前展示旧快照，请重新运行后使用。', 'warning') + warnings(staleReasons) : '';
  if (dirty) html += notice('存在未保存草稿。下方报告属于原已保存参数，草稿尚未参与计算。', 'warning');
  if (report.status !== 'ok') html += notice(`研究状态：${labelState(report.status)}。数据不足或受限项见下方诊断；未以零值代替。`, 'warning');
  html += keyValues(researchDataFacts(researchReportData(report)));
  html += keyValues([['报告时点', report.asOf], ['行情日期范围', [data.firstDate, data.lastDate].filter(Boolean).join(' 至 ')], ['股票 / 日线记录', `${number(data.assets, 0)} / ${number(data.rows, 0)}`], ['最后成熟信号日', matureDates.at(-1)], ['成熟标签结束日', labelEndDates.at(-1)], ['训练截止 / 标签截止', [training.end, training.labelEnd].filter(Boolean).join(' / ')], ['留出开始', training.holdoutStart]]);
  html += warnings(data.limitations) + warnings(report.warnings);
  html += '<h3>为什么没过：数学判据解释</h3><p class="fa-help">逐项代入实际记录的条件，区分训练资格、近期证据和账户收益。未达到某项门槛，不等于数学证明因子永久无效；RankIC 也不是收益率。</p>';
  const firstQuestionable = factors.find(factor => factor.eligibility?.status === 'rejected' && factor.eligibility?.trainingEvidence?.mean > 0)?.id;
  html += factors.map(factor => `<details class="fa-detail"${factor.id === firstQuestionable ? ' open' : ''}><summary>${esc(factor.name || factor.id)} · 公式、数值与判定依据</summary><div class="fa-math">${renderMathExplanation(explainFactorMath(report, factor))}</div></details>`).join('');
  html += '<h3>因子资格、近期证据与权重</h3><p class="fa-help">10 日为主预测期，5 / 20 日为辅助；只读取当时已成熟标签。方向由训练设置冻结，负证据不会自动反向。训练期候选统计证据尚未证明时间外增量。区间采用 HAC 稳健标准误，不能当作未来收益承诺。</p>';
  html += table(['因子', '训练资格', '资格说明', '当前状态', '基础权重', '活性倍数', '有效权重', '最后成熟信号日', '标签结束日'], factors.map(factor => [factor.name || factor.id, labelState(factor.eligibility?.status), factor.eligibility?.reason, factor.stateLabel || labelState(factor.state), percent(factor.baseWeight), number(factor.multiplier, 2), percent(factor.effectiveWeight), factor.lastMaturedDate, factor.lastMaturedLabelEndDate]), '资格在训练期确定；留出期不参与因子选择');
  html += table(['因子', '滚动窗口', '成熟样本数', '平均 Rank IC', 'HAC 标准误', 'HAC 区间下界', 'HAC 区间上界', '正值比例'], factors.flatMap(factor => list(factor.windows).map(window => [factor.name || factor.id, window.window, number(window.count, 0), fixed(window.mean), fixed(window.standardError), fixed(window.ciLow), fixed(window.ciHigh), percent(window.positiveRatio)])), '证据缺失显示“—”；重叠预测期与时间相关由 HAC 区间处理');
  const evidence = factors.filter(factor => list(factor.evidence).length);
  if (evidence.length) html += `<details class="fa-detail"><summary>逐因子证据与限制</summary>${evidence.map(factor => `<h4>${esc(factor.name || factor.id)}</h4>${warnings(factor.evidence)}`).join('')}</details>`;
  html += '<h3>每周调权轨迹</h3><p class="fa-help">每周首个交易日收盘评估，次日开盘执行，允许续持；周中风险只减仓，恢复按周进行。参数确认次数与步幅均待验证。</p>';
  html += `<details class="fa-detail"><summary>查看 ${list(report.decisions).length} 条决策记录</summary>${table(['决策日', '因子', '状态', '原倍数', '新倍数', '当时标签截止', '原因'], list(report.decisions).map(row => [row.date, names.get(row.factorId) || row.factorId, labelState(row.state), number(row.beforeMultiplier, 2), number(row.afterMultiplier, 2), row.labelEndDate, row.reason]), '每条决策只使用决策时点可见的成熟证据')}</details>`;
  html += simulationHtml(report.simulation, report);
  return html;
}

function inputField(name, label, value, { help = '', min = '', max = '', step = '1', optional = false, type = 'number' } = {}) {
  return `<label class="fa-field" for="fa-${esc(name)}">${esc(label)}<input id="fa-${esc(name)}" name="${esc(name)}" type="${type}" value="${esc(value ?? '')}"${min !== '' ? ` min="${min}"` : ''}${max !== '' ? ` max="${max}"` : ''}${type === 'number' ? ` step="${step}"` : ''}${optional ? '' : ' required'} />${help ? `<small>${esc(help)}</small>` : ''}</label>`;
}

function configHtml(config, schema) {
  const simulation = config.simulation || {}, policy = config.policy || {}, factorNames = new Map(list(schema?.factors).map(factor => [factor.id, factor.name || factor.id]));
  return `<form data-fa-form><fieldset class="fa-editor"><legend>研究参数</legend><p class="fa-help">参数均为待验证候选。保存后运行同一版本；资金可暂留空，仍可检查因子证据。</p><div class="fa-form-grid">
    ${inputField('initialCapital', '模拟起始资金（元）', simulation.initialCapital, { min: 1, step: '0.01', optional: true, help: '留空显示“资金待配置”，不计算零收益。' })}
    ${inputField('windows', '活性窗口（交易日）', list(config.windows).join(', '), { type: 'text', help: '用逗号分隔，例如 60, 120, 252。' })}
    ${inputField('topN', '最多持有股票数', simulation.topN, { min: 1 })}
    ${inputField('trainPeriods', '训练期数', config.trainPeriods, { min: 1, help: '资格与相关性筛选仅使用训练数据。' })}
    ${inputField('holdoutPeriods', '留出检验期数', config.holdoutPeriods, { min: 1, help: '留出期不参与选择或冻结方向。' })}
  </div><details class="fa-detail" data-fa-advanced><summary>进阶：数据门槛、因子方向、调权与费用假设</summary><div class="fa-form-grid">
    ${inputField('asOf', '研究截止日', config.asOf, { type: 'date', optional: true, help: '留空使用数据允许的最近时点。' })}
    ${inputField('minCrossSection', '每期最少股票数', config.minCrossSection, { min: 1 })}
    ${inputField('minPeriods', '每个窗口最少成熟期数', config.minPeriods, { min: 1 })}
    ${inputField('maxCorrelation', '训练相关性上限', config.maxCorrelation, { min: 0, max: 1, step: '0.01' })}
  </div><h4>因子构造与固定方向</h4><p class="fa-help">方向是研究假设，保存后重新运行；不会随近期结果自动翻转。</p><div class="fa-factor-editor">${list(config.factors).map((factor, index) => `<div class="fa-factor-row" data-fa-factor="${index}"><label class="fa-checkbox"><input type="checkbox" name="factor-${index}-enabled"${factor.enabled ? ' checked' : ''} />${esc(factorNames.get(factor.id) || factor.id)}</label>${inputField(`factor-${index}-lookback`, '回看期', factor.lookback, { min: 1 })}<label class="fa-field" for="fa-direction-${index}">固定方向<select id="fa-direction-${index}" name="factor-${index}-direction"><option value="1"${factor.direction === 1 ? ' selected' : ''}>原方向 +1</option><option value="-1"${factor.direction === -1 ? ' selected' : ''}>反方向 −1</option></select></label></div>`).join('')}</div>
  <h4>每周调权</h4><div class="fa-form-grid">${[
    ['stepDown', '每次降权步幅', 0, 1, '0.01'], ['stepUp', '每次恢复步幅', 0, 1, '0.01'], ['weakConfirmations', '走弱确认次数', 1, '', '1'], ['recoveryConfirmations', '恢复确认次数', 1, '', '1'],
  ].map(([key, label, min, max, step]) => inputField(key, label, policy[key], { min, max, step })).join('')}</div>
  <h4>研究模拟费用与风险假设</h4><p class="fa-help">比例用小数：0.0005 = 0.05%。复权价格只用于研究单位模拟，不能代表真实股数或可成交性。</p><div class="fa-form-grid">${[
    ['commissionRate', '单边佣金率', '0.00001'], ['minCommission', '每笔最低佣金（元）', '0.01'], ['sellTaxRate', '卖出税率', '0.00001'], ['slippageRate', '单边滑点率', '0.00001'], ['riskBudget', '最大回撤设计预算', '0.01'], ['riskReduceAt', '减仓回撤阈值', '0.01'], ['riskExitAt', '退出回撤阈值', '0.01'], ['recoveryStep', '每周恢复仓位步幅', '0.01'],
  ].map(([key, label, step]) => inputField(key, label, simulation[key], { min: 0, step })).join('')}</div></details>
  <div class="fa-actions"><button type="submit" data-fa-action="save">保存参数</button><button type="button" data-fa-action="refresh">刷新本地状态</button><button type="button" data-fa-action="download">下载报告 JSON</button></div><p class="fa-help">刷新状态会保留未保存草稿。</p></fieldset></form>`;
}

export function mountFactorActivityLab({ root = globalThis.document?.querySelector('#factor-activity-lab'), fetchImpl = globalThis.fetch, isVisible = () => true } = {}) {
  if (!root) return null;
  root.innerHTML = `<section class="panel fa-lab" aria-label="因子活性与模拟验证"><div class="fa-heading"><div><h2>因子活性与模拟验证</h2><p class="fa-help">训练筛选 → 成熟标签证据 → 每周渐进调权 → 四组研究对照</p></div><span class="fa-badge" data-fa-version>等待本地参数</span></div><div data-fa-market-data></div><div data-fa-summary></div><div data-fa-data hidden></div><div data-fa-model></div><div data-fa-config></div><p class="fa-status" data-fa-status role="status" aria-live="polite"></p><button type="button" data-fa-action="reload" hidden>载入已保存参数（替换当前草稿）</button><div data-fa-trials></div><div data-fa-report></div></section>`;
  const field = name => root.querySelector(`[data-fa-${name}]`);
  let renderedConfig = null, renderedReport = null, renderedSummary = null, renderedTrials = null, formError = '', started = false;
  const controller = createFactorActivityController({ fetchImpl, onChange: render });
  let activityState = controller.getState();
  const market = createResearchMarketDataController({
    scope: 'factor-activity', fetchImpl, save: controller.save, run: controller.run,
    onChange() { renderMarketPanel(); renderControls(activityState); },
  });
  const renderMarketPanel = mountResearchMarketDataPanel(field('market-data'), {
    controller: market,
    isModelBusy: () => activityState.busy,
    canCalculate: () => Boolean(activityState.draft && !activityState.revisionConflict && !formError),
    prepare: () => {
      if (!root.querySelector('[data-fa-form]')?.reportValidity()) return false;
      try { formError = ''; controller.setDraft(readForm()); return true; }
      catch (error) { formError = error.message; render(controller.getState()); return false; }
    },
    getLegacyData: () => activityState.schema?.dataSummary,
    getReportData: () => researchReportData(activityState.report),
    calculationStatus: () => activityState.message,
  });
  function readForm() {
    const fields = Object.fromEntries(new FormData(root.querySelector('[data-fa-form]')));
    fields.factors = list(activityState.draft.factors).map((factor, index) => ({ ...factor, enabled: Object.hasOwn(fields, `factor-${index}-enabled`), lookback: fields[`factor-${index}-lookback`], direction: fields[`factor-${index}-direction`] }));
    return parseFactorActivityDraft(activityState.draft, fields);
  }
  function renderControls(state) {
    const busy = state.busy || market.getState().busy;
    const editor = root.querySelector('.fa-editor'); if (editor) editor.disabled = busy;
    for (const button of root.querySelectorAll('[data-fa-action]')) {
      const action = button.dataset.faAction;
      button.disabled = busy || action === 'download' && (!state.report || state.stale || state.dirty || Boolean(formError)) || action === 'save' && state.revisionConflict;
    }
    field('data').hidden = market.getState().source !== 'legacy';
    root.querySelector('[data-fa-action="reload"]').hidden = !state.revisionConflict;
  }
  function render(state) {
    activityState = state;
    const data = state.schema?.dataSummary || {};
    const summaryHtml = renderActivitySummary(state);
    if (summaryHtml !== renderedSummary) { field('summary').innerHTML = summaryHtml; renderedSummary = summaryHtml; }
    field('version').textContent = state.dirty ? `草稿未保存 · 基于版本 ${state.revision}` : state.stale ? '旧报告已过期' : state.revision !== null ? `参数版本 ${state.revision}` : '等待本地参数';
    field('data').innerHTML = keyValues([['旧缓存日线记录', number(data.rows, 0)], ['交易日历', data.calendarAvailable === true ? '已提供' : '待检查'], ['旧缓存路径', data.path || data.source]]) + (state.schema && data.available === false ? notice('旧缓存行情不可用，运行将返回不足原因。', 'warning') : '') + warnings(data.limitations);
    const configKey = JSON.stringify(state.draft);
    if (state.draft) replaceMathContent(field('model'), renderActivityModelFormula(state.draft, { dirty: state.dirty }));
    const trialsHtml = renderActivityParameterTrials(state);
    if (trialsHtml !== renderedTrials) { field('trials').innerHTML = trialsHtml; renderedTrials = trialsHtml; }
    if (state.draft && (!renderedConfig || !state.dirty && (configKey !== renderedConfig || Boolean(formError)))) {
      formError = '';
      const advancedOpen = root.querySelector('[data-fa-advanced]')?.open;
      field('config').innerHTML = configHtml(state.draft, state.schema); renderedConfig = configKey;
      if (advancedOpen) root.querySelector('[data-fa-advanced]').open = true;
    }
    renderControls(state);
    renderMarketPanel();
    const status = field('status'); status.textContent = formError || state.error || state.message; status.dataset.tone = formError || state.error ? 'error' : '';
    root.querySelector('.fa-lab')?.setAttribute('aria-busy', String(state.busy));
    const reportKey = JSON.stringify([state.report, state.stale, state.staleReasons, state.dirty]);
    if (reportKey !== renderedReport) {
      const previousDetails = [...root.querySelectorAll('[data-fa-report] details')];
      const opened = previousDetails.map((element, index) => element.open ? index : -1);
      field('report').innerHTML = renderFactorActivityReport(state); renderedReport = reportKey;
      if (previousDetails.length) [...root.querySelectorAll('[data-fa-report] details')].forEach((element, index) => { element.open = opened.includes(index); });
    }
  }
  const execute = async action => { try { await action(); } catch (error) { if (!controller.getState().error) { formError = error.message; render(controller.getState()); } } };
  function changed(event) {
    if (!event.target.closest('[data-fa-form]')) return;
    try { formError = ''; controller.setDraft(readForm()); }
    catch (error) {
      formError = error.message;
      // An incomplete numeric entry is still an unsaved edit and must block run/download.
      const draft = controller.getState().draft; controller.setDraft(draft, { editorError: formError });
      render(controller.getState());
    }
  }
  root.addEventListener('input', changed); root.addEventListener('change', changed);
  root.addEventListener('submit', event => {
    if (!event.target.matches('[data-fa-form]')) return; event.preventDefault();
    if (!event.target.reportValidity()) return;
    execute(async () => { formError = ''; controller.setDraft(readForm()); await controller.save(); });
  });
  root.addEventListener('click', event => {
    const jump = event.target.closest('[data-fa-jump]');
    if (jump) {
      const name = jump.dataset.faJump;
      if (['trials', 'report', 'model'].includes(name)) field(name)?.scrollIntoView({ behavior: 'auto', block: 'start' });
      return;
    }
    const button = event.target.closest('[data-fa-action]'); if (!button || button.disabled) return;
    if (button.dataset.faAction === 'refresh') {
      execute(() => controller.refresh());
      void market.refreshStatus();
    }
    if (button.dataset.faAction === 'reload') execute(() => controller.refresh({ discardDraft: true }));
    if (button.dataset.faAction === 'download') execute(async () => {
      const report = await controller.download();
      const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
      const anchor = root.ownerDocument.createElement('a'); anchor.href = url; anchor.download = 'factor-activity-report.json'; anchor.click(); URL.revokeObjectURL(url);
    });
  });
  function start() {
    if (started || !isVisible()) return;
    started = true;
    execute(() => controller.refresh());
    void market.refreshStatus();
  }
  start();
  // Navigation changes may reveal a lazily mounted panel.
  if (!started && globalThis.MutationObserver) {
    const observer = new MutationObserver(() => { start(); if (started) observer.disconnect(); });
    observer.observe(root.ownerDocument.documentElement, { subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
  }
  // Recheck signatures while the panel is visible, without interrupting an active edit.
  const timer = globalThis.setInterval?.(() => {
    if (root.isConnected === false) { globalThis.clearInterval(timer); return; }
    if (!started || root.ownerDocument.hidden || !isVisible() || activityState.busy || market.getState().busy) return;
    const focused = root.ownerDocument.activeElement;
    if (focused?.closest?.('[data-fa-form]')) return;
    execute(() => controller.refresh());
  }, 30000);
  return controller;
}
