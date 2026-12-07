const API = '/investor-research-api';
const DRAFT_KEY = 'mquant.investor-research.draft.v1';
const JOB_KEY = 'mquant.investor-research.active-job.v1';
const PARAMS = {
  holdDays: ['持有期（交易日）', 2, 20, 1],
  lookback: ['回看窗口（交易日）', 5, 60, 1],
  volumeRatio: ['放量倍数', 1, 5, 0.01],
  moveThreshold: ['跌幅阈值（%）', 0.5, 30, 0.1, 100],
  feeRate: ['单边费率（%）', 0, 2, 0.001, 100],
  slippage: ['单边滑点（%）', 0, 2, 0.001, 100],
  maxPositions: ['每批最多持有（只）', 2, 20, 1],
};
const SIGNAL_PARAMS = {
  volume_breakout: ['volumeRatio'],
  pullback_breakout: ['moveThreshold', 'volumeRatio'],
  reversal: ['moveThreshold'],
  low_volatility: [],
};
const VERDICTS = {
  reject: '淘汰',
  more_evidence: '补证据',
  paper_observation: '进入模拟观察',
};
const JOB_STATES = { running: '研究进行中', completed: '已完成', failed: '运行失败' };

function browserStorage() {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function createInvestorResearchController({
  fetchImpl = (...args) => globalThis.fetch(...args),
  storage = browserStorage(),
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  function read(key) {
    try {
      return JSON.parse(storage?.getItem(key) ?? 'null');
    } catch {
      return null;
    }
  }

  function write(key, value) {
    try {
      if (value === null) storage?.removeItem(key);
      else storage?.setItem(key, JSON.stringify(value));
    } catch {
      // Storage may be disabled by the browser.
    }
  }

  const draft = read(DRAFT_KEY);
  const savedJob = read(JOB_KEY);
  const savedPlan = draft?.plan?.schema === 'investor-plan.v1' ? draft.plan : null;
  const listeners = new Set();
  let state = {
    phase: savedPlan ? 'plan' : 'idea',
    idea: typeof draft?.idea === 'string' ? draft.idea : '',
    templateId: typeof draft?.templateId === 'string' ? draft.templateId : '',
    options: draft?.options ?? {},
    plan: savedPlan,
    schema: null,
    schemaError: '',
    busy: '',
    error: '',
    resolution: null,
    preflight: null,
    acceptExclusions: false,
    activeJobId: typeof savedJob?.jobId === 'string' ? savedJob.jobId : '',
    runSample: savedJob?.sample ?? null,
    job: null,
    history: [],
    historyLoaded: false,
    historyError: '',
  };

  function update(next, notify = true) {
    state = { ...state, ...next };
    if (notify) for (const listener of listeners) listener(state);
  }

  function saveDraft() {
    const { idea, templateId, options, plan } = state;
    write(DRAFT_KEY, { idea, templateId, options, plan });
  }

  function rememberJob(activeJobId, sample = null) {
    write(JOB_KEY, activeJobId ? { jobId: activeJobId, sample } : null);
    update({ activeJobId, ...(sample ? { runSample: sample } : {}) }, false);
  }

  async function request(path, body) {
    let response;
    try {
      response = await fetchImpl(API + path, body === undefined ? {} : {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      throw new Error('暂时无法连接策略研究服务。请检查本机服务后重试。');
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error('登录状态已失效，请重新登录后再试。');
    }
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) {
      const error = new Error(result?.error || '策略研究服务暂时无法返回结果，请稍后重试。');
      error.code = result?.code;
      error.status = response.status;
      throw error;
    }
    return result;
  }

  async function loadSchema() {
    update({ schemaError: '' });
    try {
      update({ schema: await request('/schema') });
    } catch (error) {
      update({ schemaError: error.message });
    }
  }

  async function loadHistory() {
    try {
      const result = await request('/history');
      update({ history: result.runs ?? [], historyLoaded: true, historyError: '' });
    } catch (error) {
      update({ historyError: error.message });
    }
  }

  function resetSample() {
    return { preflight: null, acceptExclusions: false };
  }

  function resetIdea() {
    return { phase: 'idea', plan: null, options: {}, resolution: null, job: null, error: '', ...resetSample() };
  }

  function setIdea(idea) {
    if (state.busy || state.activeJobId || state.phase !== 'idea') return;
    update({ ...resetIdea(), idea, templateId: '' }, false);
    saveDraft();
  }

  function selectTemplate(templateId) {
    if (state.busy || state.activeJobId || state.phase !== 'idea') return;
    const template = state.schema?.templates?.find(({ id }) => id === templateId);
    if (!template) return;
    update({ ...resetIdea(), idea: template.example, templateId });
    saveDraft();
  }

  function editIdea(clear = false) {
    if (state.busy || state.activeJobId) return;
    update({ ...resetIdea(), ...(clear ? { idea: '', templateId: '' } : {}) });
    saveDraft();
  }

  function reuseRules() {
    const plan = state.job?.report?.plan;
    if (state.busy || state.activeJobId || !plan) return;
    update({ ...resetIdea(), phase: 'plan', plan, idea: plan.idea, templateId: plan.templateId });
    saveDraft();
  }

  function returnToDraft() {
    if (state.busy || state.activeJobId) return;
    update({ phase: state.plan ? 'plan' : 'idea', job: null, error: '', ...resetSample() });
  }

  async function buildPlan(options) {
    const { idea, templateId } = state;
    const payload = { idea };
    if (templateId) payload.templateId = templateId;
    if (options) payload.options = options;
    const response = await request('/plan', payload);
    if (response.status !== 'ready' || !response.plan) {
      update({ ...resetIdea(), resolution: response });
      saveDraft();
      return null;
    }
    const { plan } = response;
    update({ phase: 'plan', plan, templateId: plan.templateId, options: {}, resolution: null });
    saveDraft();
    return plan;
  }

  async function makePlan() {
    if (state.busy || state.activeJobId || state.phase !== 'idea' || !state.idea.trim()) return;
    update({ busy: 'plan', error: '' });
    try {
      await buildPlan();
    } catch (error) {
      update({ error: error.message });
    } finally {
      update({ busy: '' });
    }
  }

  function setOption(key, value) {
    if (state.busy || state.phase !== 'plan' || !Object.hasOwn(PARAMS, key)) return;
    update({ options: { ...state.options, [key]: value } }, false);
    saveDraft();
  }

  function parseOptions() {
    const options = {};
    for (const [key, value] of Object.entries(state.options)) {
      if (!Object.hasOwn(PARAMS, key)) continue;
      const [label, min, max, step, displayFactor = 1] = PARAMS[key];
      const number = Number(value);
      if (value === '' || !Number.isFinite(number) || number < min || number > max ||
          (step === 1 && !Number.isInteger(number))) {
        throw new Error(`请将${label}填写为 ${min} 至 ${max} 之间的${step === 1 ? '整数' : '数值'}。`);
      }
      options[key] = Number((number / displayFactor).toFixed(8));
    }
    return options;
  }

  function backToRules() {
    if (state.busy || state.activeJobId || !state.plan) return;
    update({ phase: 'plan', job: null, error: '', ...resetSample() });
  }

  async function checkData() {
    if (state.busy || state.activeJobId || !state.plan || !['plan', 'preflight'].includes(state.phase)) return;
    update({ busy: 'data', error: '', ...resetSample(), phase: 'plan' });
    try {
      const options = parseOptions();
      const currentOptions = Object.fromEntries(Object.keys(PARAMS).map((key) => [key, state.plan[key]]));
      const plan = Object.keys(options).length ? await buildPlan({ ...currentOptions, ...options }) : state.plan;
      if (!plan) return;
      const preflight = await request('/preflight', { plan });
      update({ phase: 'preflight', preflight });
    } catch (error) {
      update({ error: error.code === 'PREFLIGHT_IN_PROGRESS' ?
        '另一份研究正在检查数据。当前规则已经保留，稍后可重新检查数据。' : error.message });
    } finally {
      update({ busy: '' });
    }
  }

  function setAcceptExclusions(acceptExclusions) {
    if (state.busy || state.phase !== 'preflight') return;
    update({ acceptExclusions: Boolean(acceptExclusions) });
  }

  async function inspectJob(jobId) {
    let lastStage = '';
    while (true) {
      const job = await request('/runs/' + encodeURIComponent(jobId));
      if (job.state !== 'running') {
        const wasActive = Boolean(state.activeJobId);
        rememberJob('');
        update({ job, phase: job.state === 'completed' && job.report ? 'result' : 'run' });
        if (wasActive) await loadHistory();
        return;
      }
      if (job.stage !== lastStage || !state.activeJobId) {
        if (!state.activeJobId) rememberJob(jobId);
        update({ job, phase: 'run' });
        lastStage = job.stage;
      }
      await delay(1100);
    }
  }

  function handleJobReadError(error) {
    if (error.status === 404 && state.activeJobId) {
      rememberJob('');
      update({ job: null });
    }
    update({ error: error.message });
  }

  async function restore(jobId) {
    if (state.busy || (state.activeJobId && state.activeJobId !== jobId) || !jobId) return;
    update({ busy: 'job', error: '', ...(state.activeJobId ? { phase: 'run' } : {}) });
    try {
      await inspectJob(jobId);
    } catch (error) {
      handleJobReadError(error);
    } finally {
      update({ busy: '' });
    }
  }

  async function run() {
    const { busy, activeJobId, phase, plan, preflight, acceptExclusions } = state;
    if (busy || activeJobId || phase !== 'preflight' || preflight?.status !== 'ready' ||
        !preflight.data?.dataHash || (preflight.data.excluded?.length && !acceptExclusions)) return;
    update({ busy: 'start', error: '', job: null });
    try {
      const job = await request('/runs', {
        plan, dataHash: preflight.data.dataHash, confirmed: true, acceptExclusions,
      });
      const { data, limitations } = preflight;
      rememberJob(job.jobId, {
        jobId: job.jobId,
        plan: { feeRate: plan.feeRate, slippage: plan.slippage },
        data: {
          startDate: data.startDate, endDate: data.endDate, expectedDate: data.expectedDate,
          ageTradingDays: data.ageTradingDays, sourceLabel: data.sourceLabel, adjustment: data.adjustment,
          poolName: data.poolName, requestedAssets: data.requestedAssets, eligibleAssets: data.eligibleAssets,
          excludedCount: data.excluded?.length ?? 0,
        },
        limitations,
      });
      update({ job, phase: 'run', busy: 'job' });
      await inspectJob(job.jobId);
    } catch (error) {
      if (state.activeJobId) {
        handleJobReadError(error);
      } else if (error.code === 'DATA_CHANGED' || error.code === 'PREFLIGHT_BLOCKED') {
        update({ phase: 'plan', error: error.message, ...resetSample() });
      } else if (error.code === 'EXCLUSIONS_NOT_ACCEPTED') {
        update({ error: error.message, acceptExclusions: false });
      } else {
        update({ error: error.message });
        await loadHistory();
      }
    } finally {
      update({ busy: '' });
    }
  }

  async function initialize() {
    await Promise.all([loadSchema(), loadHistory(), state.activeJobId && restore(state.activeJobId)]);
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    initialize, loadSchema, loadHistory, setIdea, selectTemplate, editIdea, reuseRules, returnToDraft, makePlan,
    setOption, backToRules, checkData, setAcceptExclusions, run, restore,
  };
}

const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => entities[character]);
const count = (value) => Number.isFinite(value) ? value.toLocaleString('zh-CN') : '未提供';
const percent = (value, digits = 2) => Number.isFinite(value) ? `${(value * 100).toFixed(digits)}%` : '未计算';
const percentagePoints = (value) => Number.isFinite(value) ? `${(value * 100).toFixed(2)} 个百分点` : '未计算';
const dateRange = (start, end) => start && end ? `${start} 至 ${end}` : '未提供';
const disable = (test) => test ? ' disabled' : '';

function list(items = [], className = 'irl-bullets') {
  return items.length ? `<ul class="${className}">${items.map((item) => `<li>${escape(item)}</li>`).join('')}</ul>` : '';
}

function definitionList(items, className) {
  return `<dl class="${className}">${items.map(([label, value]) =>
    `<div><dt>${escape(label)}</dt><dd>${escape(value)}</dd></div>`).join('')}</dl>`;
}

function button(action, label, { primary = false, disabled = false, value = '' } = {}) {
  return `<button type="button" class="irl-button${primary ? ' irl-primary' : ''}" data-irl-action="${action}" data-irl-focus="${escape(action + value)}"${value ? ` data-irl-value="${escape(value)}"` : ''}${disable(disabled)}>${escape(label)}</button>`;
}

function sectionHeading(title, description) {
  return `<header class="irl-section-head"><h3 data-irl-heading tabindex="-1">${title}</h3>${description ? `<p>${description}</p>` : ''}</header>`;
}

function renderIdea({ idea, templateId, schema, schemaError, resolution, busy }) {
  const templates = schema?.templates ?? [];
  return `<div class="irl-idea-layout">
    <form class="irl-worksheet" data-irl-form="idea">
      ${sectionHeading('写下你想验证的规则')}
      <label for="irl-idea">策略想法</label>
      <textarea id="irl-idea" data-irl-focus="idea" name="idea" required rows="4" maxlength="${escape(schema?.capabilities?.maxIdeaLength ?? 1000)}" aria-describedby="irl-idea-help"
        placeholder="例如：放量突破前期高点"${disable(busy)}>${escape(idea)}</textarea>
      <p class="irl-muted" id="irl-idea-help">目前识别四类 A 股日线量价规则。可以选一个范例，再核对识别到的条件和参数。</p>
      ${resolution ? `<div class="irl-notice" data-irl-idea-feedback data-tone="warning" role="status">
        <strong>${escape(resolution.message || '这条想法还不能生成规则。')}</strong>
        ${resolution.unsupported?.length ? `<p>暂不支持的条件包括 ${escape(resolution.unsupported.join('、'))}。</p>` : ''}
        ${list(resolution.questions)}
      </div>` : ''}
      <div class="irl-actions">
        <button type="submit" class="irl-button irl-primary" data-irl-focus="submit-idea"${disable(busy)}>${busy === 'plan' ? '正在识别…' : '生成规则'}</button>
      </div>
    </form>
    <aside class="irl-examples" aria-labelledby="irl-examples-title">
      <h3 id="irl-examples-title">从这些规则开始</h3>
      ${templates.length ? `<ul>${templates.map(({ id, title, description }) => `<li><button type="button"
        data-irl-action="template" data-irl-value="${escape(id)}" data-irl-focus="template-${escape(id)}"
        aria-pressed="${templateId === id}"${disable(busy)}><strong>${escape(title)}</strong><span>${escape(description)}</span></button></li>`).join('')}</ul>` :
        schemaError ? `<p class="irl-muted" role="status">${escape(schemaError)}</p>${button('schema', '重载范例')}` : '<p class="irl-muted" role="status">正在读取范例…</p>'}
    </aside>
  </div>`;
}

function paramInput(key, { plan, options, busy }) {
  const [label, min, max, step, factor = 1] = PARAMS[key];
  const value = options[key] ?? Number((plan[key] * factor).toFixed(8));
  return `<label class="irl-field">${label}<input type="number" name="${key}" data-irl-option="${key}"
    data-irl-focus="option-${key}" value="${escape(value)}" min="${min}" max="${max}" step="${step === 1 ? '1' : 'any'}" required${disable(busy)}></label>`;
}

function costs(plan) {
  if (!plan || !Number.isFinite(plan.feeRate) || !Number.isFinite(plan.slippage)) return '未提供';
  const rate = (value) => `${Number((value * 100).toFixed(6))}%`;
  return `单边费率 ${rate(plan.feeRate)}，滑点 ${rate(plan.slippage)}（买卖各扣一次）`;
}

function rules(plan) {
  return definitionList((plan?.rules ?? []).map(({ label, value }) => [label, value]), 'irl-rules');
}

function renderPlan(state) {
  const { plan, busy } = state;
  const coreParams = ['holdDays', 'lookback', ...(SIGNAL_PARAMS[plan.templateId] ?? [])];
  return `<section class="irl-sheet">
    ${sectionHeading('核对这次要检验的规则', '修改参数后，检查数据时会更新规则。')}
    <div class="irl-plan-layout">
      <section class="irl-rule-preview" aria-labelledby="irl-rule-title">
        <h4 id="irl-rule-title">${escape(plan.title)}</h4>
        ${rules(plan)}
        ${list(plan.assumptions, 'irl-rule-notes')}
      </section>
      <form class="irl-parameters" data-irl-form="preflight">
        <fieldset>
          <legend>调整规则</legend>
          <div class="irl-fields">${coreParams.map((key) => paramInput(key, state)).join('')}</div>
        </fieldset>
        <details class="irl-details" data-irl-details="settings">
          <summary>成本与持仓上限</summary>
          <div class="irl-fields">${['feeRate', 'slippage', 'maxPositions'].map((key) => paramInput(key, state)).join('')}</div>
        </details>
        <div class="irl-actions">
          <button type="submit" class="irl-button irl-primary" data-irl-focus="submit-data"${disable(busy)}>${busy === 'data' ? '正在检查…' : '检查数据'}</button>
          ${button('edit', '修改想法', { disabled: busy })}
        </div>
      </form>
    </div>
  </section>`;
}

function eligibleStocks(data) {
  if (!data?.eligible?.length) return '';
  return `<details class="irl-details" data-irl-details="eligible">
    <summary>纳入股票名单（${count(data.eligible.length)} 只）</summary>
    <ul class="irl-stock-list">${data.eligible.map(({ code, name }) =>
      `<li>${escape(code)} ${escape(name)}</li>`).join('')}</ul>
  </details>`;
}

function excludedStocks(data) {
  if (!data?.excluded?.length) return '';
  return `<div class="irl-excluded">
    <h4>本轮排除 ${count(data.excluded.length)} 只股票</h4>
    <div class="irl-table-scroll irl-exclusion-scroll" tabindex="0" role="region" aria-label="排除股票名单与理由">
      <table class="irl-table">
        <thead><tr><th scope="col">股票</th><th scope="col">排除原因</th></tr></thead>
        <tbody>${data.excluded.map(({ code, name, reason }) =>
          `<tr><td>${escape(code)} ${escape(name)}</td><td>${escape(reason)}</td></tr>`).join('')}</tbody>
      </table>
    </div>
  </div>`;
}

function friendlySource(label) {
  return label
    ?.replaceAll('eastmoney.daily.qfq', '东方财富日线')
    .replaceAll('sina.daily.qfq', '新浪日线')
    .replaceAll('tencent.daily.qfq', '腾讯日线');
}

function rawSourceDetails(data) {
  if (!data?.sourceLabel) return '';
  return definitionList([['行情来源标识', data.sourceLabel]], 'irl-rules');
}

function sampleSummary(data, plan) {
  if (!data?.endDate) return '';
  const excluded = data.excluded?.length ?? data.excludedCount ?? 0;
  return definitionList([
    ['行情区间', dateRange(data.startDate, data.endDate)],
    ['应有数据截止日', data.expectedDate ?
      `${data.expectedDate}${Number.isFinite(data.ageTradingDays) ? `（滞后 ${data.ageTradingDays} 个交易日）` : ''}` : '未提供'],
    ['样本范围', `${data.poolName || 'A 股日线股票池'}，纳入 ${count(data.eligibleAssets)} / ${count(data.requestedAssets)} 只，排除 ${count(excluded)} 只`],
    ['行情来源', [friendlySource(data.sourceLabel), data.adjustment].filter(Boolean).join('，') || '未提供'],
    ['交易成本', costs(plan)],
  ], 'irl-provenance');
}

function checkList(checks = []) {
  const labels = { fail: '阻塞', warn: '注意', pass: '通过' };
  if (!checks.length) return '';
  return `<ul class="irl-checks">${checks.map((check) => {
    if (typeof check === 'string') return `<li>${escape(check)}</li>`;
    return `<li><span class="irl-check-state" data-tone="${escape(check.state)}">${escape(labels[check.state] ?? check.state)}</span>
      <div><strong>${escape(check.label)}</strong><p>${escape(check.id === 'source' ? friendlySource(check.detail) : check.detail)}</p></div></li>`;
  }).join('')}</ul>`;
}

function renderPreflight({ preflight, plan, acceptExclusions, busy }) {
  const { data, status, checks, limitations, repairActions } = preflight;
  const isReady = status === 'ready';
  const excluded = data?.excluded?.length ?? 0;
  const signal = plan.rules?.[0]?.value;
  return `<section class="irl-sheet">
    ${sectionHeading(isReady ? '确认本轮研究样本' : '当前数据暂时无法运行',
      isReady ? '回测使用下方确认的日线快照和股票范围。' : '处理下方问题后，可以重新检查数据。')}
    <div class="irl-final-rule">
      <strong>${escape(plan.title)} · 持有 ${count(plan.holdDays)} 个交易日</strong>
      ${signal ? `<p>${escape(signal)}</p>` : ''}
      <p>每批最多持有 ${count(plan.maxPositions)} 只</p>
    </div>
    ${sampleSummary(data, plan)}
    ${checkList(checks)}
    ${list(limitations, 'irl-limitations')}
    ${list(repairActions)}
    ${eligibleStocks(data)}
    ${excludedStocks(data)}
    ${data?.sourceLabel ? `<details class="irl-details" data-irl-details="source"><summary>行情来源标识</summary><p>${escape(data.sourceLabel)}</p></details>` : ''}
    ${isReady && excluded ? `<label class="irl-consent"><input type="checkbox" name="accept-exclusions" data-irl-focus="consent"${acceptExclusions ? ' checked' : ''}${disable(busy)}>
      <span>我接受排除上述 ${count(excluded)} 只股票，按剩余样本运行。</span></label>` : ''}
    <div class="irl-actions">
      ${isReady
        ? button('run', busy === 'start' ? '正在启动…' : '确认规则并运行', { primary: true, disabled: busy || (excluded && !acceptExclusions) })
        : button('check', '重新检查数据', { primary: true, disabled: busy })}
      ${button('rules', '返回修改规则', { disabled: busy })}
    </div>
  </section>`;
}

function renderRunning({ job, activeJobId, busy, plan, runSample, error }) {
  const failed = job?.state === 'failed';
  const running = activeJobId && !failed;
  const sample = runSample?.jobId === (job?.jobId ?? activeJobId) ? runSample : null;
  const title = failed ? '本轮研究未能完成' : running ? '正在检验这条规则' : '研究任务暂未返回报告';
  const stage = job?.stage === 'preflight' ? '正在复核数据快照和研究样本。' : '正在计算验证期的策略与基准。';
  return `<section class="irl-sheet">
    ${sectionHeading(title)}
    ${running && busy ? `<p class="irl-running" role="status"><span aria-hidden="true"></span>${stage}</p>` : ''}
    ${running && !busy ? '<p class="irl-muted">已保留研究任务。恢复连接后可以继续查看进度。</p>' : ''}
    ${failed ? `<div class="irl-notice" data-tone="failure" role="alert">${escape(job.error || '研究服务未返回报告。')}</div>` : ''}
    ${sampleSummary(sample?.data, sample?.plan)}
    ${list(sample?.limitations, 'irl-limitations')}
    ${!sample?.data && running ? '<p class="irl-muted">核验后的数据日期、样本和费用随报告显示。</p>' : ''}
    ${!running && !failed && !error ? '<p class="irl-muted">可以从最近研究中重新打开任务。</p>' : ''}
    <div class="irl-actions">
      ${running && !busy ? button('restore', '继续查看进度', { primary: true, value: activeJobId }) : ''}
      ${!running ? button(plan ? 'rules' : 'edit', plan ? '返回草稿规则' : '返回策略想法', { disabled: busy }) : ''}
    </div>
  </section>`;
}

function renderChart(series = [], periods = []) {
  const points = series.map((point) => ({ ...point, timestamp: Date.parse(point.date) }));
  const valid = points.filter(({ timestamp, strategy, benchmark }) =>
    Number.isFinite(timestamp) && (Number.isFinite(strategy) || Number.isFinite(benchmark)));
  if (valid.length < 2) return '<p class="irl-muted">当前报告没有足够的净值记录绘制曲线。</p>';

  const gaps = periods.filter(({ state }) => state === 'skipped').map(({ entryDate, exitDate }) =>
    ({ entryDate, exitDate, start: Date.parse(entryDate), end: Date.parse(exitDate) }))
    .filter(({ start, end }) => Number.isFinite(start) && Number.isFinite(end) && start <= end);
  const firstDate = Math.min(valid[0].timestamp, ...gaps.map(({ start }) => start));
  const lastDate = Math.max(valid.at(-1).timestamp, ...gaps.map(({ end }) => end));
  const values = valid.flatMap(({ strategy, benchmark }) => [strategy, benchmark]).filter(Number.isFinite);
  const min = Math.min(1, ...values);
  const max = Math.max(1, ...values);
  const padding = Math.max((max - min) * 0.08, 0.005);
  const low = min - padding;
  const high = max + padding;
  const x = (timestamp) => (timestamp - firstDate) / Math.max(1, lastDate - firstDate) * 720;
  const y = (value) => (high - value) / (high - low) * 220;
  const fixed = (number) => number.toFixed(2);
  const labelDate = (time) => new Date(time).toISOString().slice(0, 10);

  function line(key) {
    const segments = [];
    let segment = [];
    let previous;
    for (const point of points) {
      const available = Number.isFinite(point.timestamp) && Number.isFinite(point[key]);
      const crossesGap = gaps.some(({ start, end }) => previous < end && point.timestamp >= start);
      if (segment.length && (!available || crossesGap)) {
        segments.push(segment);
        segment = [];
      }
      if (available) segment.push([fixed(x(point.timestamp)), fixed(y(point[key]))]);
      previous = point.timestamp;
    }
    if (segment.length) segments.push(segment);
    return segments.map((coordinates) => {
      if (coordinates.length === 1) {
        const [cx, cy] = coordinates[0];
        return `<circle class="irl-chart-point irl-chart-${key}" cx="${cx}" cy="${cy}" r="2.5" vector-effect="non-scaling-stroke"/>`;
      }
      return `<polyline class="irl-chart-${key}" fill="none" vector-effect="non-scaling-stroke" points="${coordinates.map((coordinate) => coordinate.join(',')).join(' ')}"/>`;
    }).join('');
  }

  return `<figure class="irl-chart">
    <div class="irl-chart-top"><h4>验证期净值</h4><div class="irl-legend" aria-hidden="true"><span>策略</span><span>同池等权基准</span>${gaps.length ? '<span class="irl-legend-gap">数据缺口</span>' : ''}</div></div>
    <div class="irl-chart-body">
      <div class="irl-chart-y" aria-hidden="true">${[high, high - (high - low) * .25, (high + low) / 2, low + (high - low) * .25, low].map((value) => `<span>${fixed(value)}</span>`).join('')}</div>
      <svg viewBox="0 0 720 220" role="img" aria-label="验证期策略与同池等权基准净值曲线" preserveAspectRatio="none">
        ${[0, 55, 110, 165, 220].map((height) => `<line class="irl-chart-gridline" x1="0" x2="720" y1="${height}" y2="${height}" vector-effect="non-scaling-stroke"/>`).join('')}
        ${gaps.map(({ start, end, entryDate, exitDate }) => `<rect class="irl-chart-gap" x="${fixed(x(start))}" y="0"
          width="${fixed(Math.max(1, x(end) - x(start)))}" height="220"><title>${escape(entryDate)} 至 ${escape(exitDate)}，该批次未计入净值</title></rect>`).join('')}
        <line class="irl-chart-reference" x1="0" x2="720" y1="${fixed(y(1))}" y2="${fixed(y(1))}" vector-effect="non-scaling-stroke"/>
        ${line('benchmark')}${line('strategy')}
      </svg>
      <div class="irl-chart-x" aria-hidden="true"><time>${labelDate(firstDate)}</time><time>${labelDate(lastDate)}</time></div>
    </div>
    <figcaption>净值以 1 为起点。曲线反映分段研究组合的估值，真实账户成交尚待验证。${gaps.length ? '跳过的批次留空，未估计期间收益。' : ''}</figcaption>
  </figure>`;
}

function renderTrades(trades = []) {
  if (!trades.length) return '<p class="irl-muted">该报告没有可展示的交易样本。</p>';
  return `<div class="irl-table-scroll" tabindex="0" role="region" aria-label="交易样本明细">
    <table class="irl-table irl-trades">
      <thead><tr>${['股票', '信号日', '买入日 / 开盘价', '退出日 / 收盘价', '持仓权重', '费用前收益', '扣费后收益'].map((label) =>
        `<th scope="col">${label}</th>`).join('')}</tr></thead>
      <tbody>${trades.map((trade) => `<tr>${[
        `${trade.code} ${trade.name ?? ''}`, trade.signalDate,
        `${trade.entryDate} / ${trade.entryPrice}`, `${trade.exitDate} / ${trade.exitPrice}`,
        percent(trade.weight), percent(trade.grossReturn), percent(trade.netReturn),
      ].map((value) => `<td>${escape(value)}</td>`).join('')}</tr>`).join('')}</tbody>
    </table>
  </div>`;
}

function renderReport({ job, busy, plan: draftPlan, idea }) {
  const { report, jobId } = job;
  const { plan, data, verdict, metrics = {}, validation = {}, limitations, qualityChecks } = report;
  const reasons = verdict?.reasons?.filter((reason) => reason !== verdict.summary);
  const [ciLow, ciHigh] = metrics.excessCI ?? [];
  const confidence = Number.isFinite(ciLow) && Number.isFinite(ciHigh) ?
    `${(ciLow * 100).toFixed(2)} 至 ${percentagePoints(ciHigh)}` : '未计算';
  const verdictCode = Object.hasOwn(VERDICTS, verdict?.code) ? verdict.code : 'more_evidence';
  const drawdown = Number.isFinite(metrics.maxDrawdown) ? Math.abs(metrics.maxDrawdown) : null;
  return `<section class="irl-sheet irl-result">
    <header class="irl-result-head">
      <h3 data-irl-heading tabindex="-1">${escape(plan?.title || '本轮研究结论')}</h3>
      <a class="irl-button" href="${API}/runs/${encodeURIComponent(jobId)}/download" download>导出 JSON 报告</a>
    </header>
    <div class="irl-verdict" data-verdict="${verdictCode}">
      <div><h4>${escape(VERDICTS[verdictCode])}</h4>
      <p>${escape(verdict?.summary || '当前报告没有给出可用的结论。')}</p>
      ${list(reasons)}</div>
      ${verdict?.nextSteps?.length ? `<div class="irl-next"><h5>下一步</h5>${list(verdict.nextSteps)}</div>` : ''}
    </div>
    ${definitionList([
      ['扣费后净收益', percent(metrics.totalReturn)],
      ['同口径基准', percent(metrics.benchmarkReturn)],
      ['累计收益差', percentagePoints(metrics.excessReturn)],
      ['批次期末最大回撤', percent(drawdown)],
      ['不重叠验证批次', count(metrics.independentPeriods)],
    ], 'irl-metrics')}
    <p class="irl-muted irl-drawdown-note">回撤按每批结束时的净值计算，持有期内的回撤未计入。</p>
    <div class="irl-validation">
      ${definitionList([
        ['开发期', dateRange(validation.trainStart, validation.trainEnd)],
        ['留出验证期', dateRange(validation.testStart, validation.testEnd)],
        ['隔离期', Number.isFinite(validation.embargoDays) ? `${validation.embargoDays} 个交易日` : '未提供'],
        ['每批收益差估计区间', confidence],
        ['费用影响（占初始资金）', percent(metrics.fees)],
      ], 'irl-provenance')}
      ${sampleSummary(data, plan)}
    </div>
    ${list(limitations, 'irl-limitations')}
    ${renderChart(report.series, report.periods)}
    <details class="irl-details" data-irl-details="report-rules"><summary>完整规则与假设</summary>${rules(plan)}${list(plan?.assumptions)}</details>
    <details class="irl-details" data-irl-details="method">
      <summary>统计口径与数据质量</summary>
      ${definitionList([
        ['基准', validation.baseline || '未提供'],
        ['计算方法', validation.method || '未提供'],
        ['区间估计方法', validation.intervalMethod || '未提供'],
        ['有持仓的验证批次', count(validation.activeSignalPeriods)],
        ['全现金的验证批次', count(validation.cashPeriods)],
        ['平均现金占比', percent(validation.averageCashWeight)],
        ['信号交易笔数', count(metrics.signalTrades)],
        ['扣费后盈利的交易占比', percent(metrics.winRate)],
        ['每批平均收益差', percentagePoints(metrics.excessMean)],
        ['因数据缺口跳过的批次', count(validation.skippedPeriods)],
      ], 'irl-rules')}
      ${list(validation.skippedReasons?.map(({ signalDate, reason }) => `${signalDate} ${reason}`))}
      ${checkList(qualityChecks)}
      ${rawSourceDetails(data)}
      ${eligibleStocks(data)}
      ${excludedStocks(data)}
    </details>
    <details class="irl-details" data-irl-details="trades"><summary>交易样本（${count(report.trades?.length ?? 0)} 笔）</summary>${renderTrades(report.trades)}</details>
    <div class="irl-actions">
      ${draftPlan || idea.trim() ? button('draft', '返回当前草稿', { disabled: busy }) : ''}
      ${button('reuse', '沿用规则做新研究', { disabled: busy })}
      ${button('new', '输入新想法', { disabled: busy })}
    </div>
  </section>`;
}

function renderHistory(state) {
  const { history, historyLoaded, historyError, busy, activeJobId } = state;
  return `<details class="irl-history" data-irl-details="history">
    <summary>最近研究${history.length ? ` <span>${count(history.length)}</span>` : ''}</summary>
    <div class="irl-history-content">
      ${historyError ? `<p class="irl-muted" role="status">${escape(historyError)}</p>` : ''}
      ${history.length ? `<ul>${history.map(({ jobId, title, createdAt, dataEnd, state: status, verdict }) => `<li>
        <div><strong>${escape(title || '策略研究')}</strong><span>${escape(historyDate(createdAt))}${dataEnd ? ` · 行情至 ${escape(dataEnd)}` : ''}</span></div>
        <span class="irl-history-state">${escape(VERDICTS[verdict] || JOB_STATES[status] || status)}</span>
        ${button('restore', status === 'running' ? '查看进度' : '打开', { value: jobId, disabled: busy || (activeJobId && activeJobId !== jobId) })}
      </li>`).join('')}</ul>` : `<p class="irl-muted">${historyLoaded ? '完成或启动研究后，可在这里找回任务。' : '等待读取研究记录。'}</p>`}
      ${button('history', '刷新记录')}
    </div>
  </details>`;
}

function historyDate(date) {
  const parsed = Date.parse(date);
  if (!Number.isFinite(parsed)) return '日期未提供';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(parsed);
}

export function renderInvestorResearch(state) {
  const review = state.phase === 'run' ? 3 : ['idea', 'plan', 'preflight', 'result'].indexOf(state.phase);
  const panels = {
    idea: renderIdea,
    plan: renderPlan,
    preflight: renderPreflight,
    run: renderRunning,
    result: renderReport,
  };
  return `<section class="irl-lab" aria-labelledby="irl-title">
    <header class="irl-head">
      <h2 id="irl-title">数学建模</h2>
      <p>把量价想法变成可核对的规则，用真实 A 股日线检验它扣除成本后是否还有优势。</p>
    </header>
    <ol class="irl-progress" aria-label="研究流程">
      ${['写想法', '核对规则', '检查数据', '查看结论'].map((label, index) =>
        `<li${review === index ? ' aria-current="step"' : ''}${review > index ? ' data-done' : ''}><span aria-hidden="true">${review > index ? '✓' : index + 1}</span>${label}</li>`).join('')}
    </ol>
    ${state.error ? `<p data-irl-error class="irl-notice" data-tone="failure" role="alert">${escape(state.error)}</p>` : ''}
    ${panels[state.phase](state)}
    ${renderHistory(state)}
  </section>`;
}

export function mountInvestorResearch(root, options = {}) {
  const controller = createInvestorResearchController(options);
  const document = root.ownerDocument;
  const detailStates = new Map();
  let previousPhase = '';
  let retryFocus = '';

  function render(state) {
    const active = document.activeElement;
    const focusKey = root.contains(active) ? active.dataset.irlFocus : active === document.body ? retryFocus : '';
    const focusHeading = root.contains(active) && active.hasAttribute('data-irl-heading');
    const selection = active?.tagName === 'TEXTAREA' ? [active.selectionStart, active.selectionEnd] : null;
    const phaseChanged = previousPhase && state.phase !== previousPhase;
    for (const details of root.querySelectorAll('details[data-irl-details]')) {
      detailStates.set(details.dataset.irlDetails, details.open);
    }
    root.innerHTML = renderInvestorResearch(state);
    previousPhase = state.phase;
    for (const details of root.querySelectorAll('details[data-irl-details]')) {
      details.open = detailStates.get(details.dataset.irlDetails) ?? false;
    }
    if (phaseChanged && root.getClientRects().length &&
        (focusKey || focusHeading || active === document.body)) {
      retryFocus = '';
      root.querySelector('[data-irl-heading]')?.focus();
    } else if (focusKey) {
      const target = [...root.querySelectorAll('[data-irl-focus]')].find((node) => node.dataset.irlFocus === focusKey);
      retryFocus = target?.disabled && state.busy ? focusKey : '';
      if (target && !target.disabled) {
        target.focus({ preventScroll: true });
        if (target.tagName === 'TEXTAREA' && selection) target.setSelectionRange(...selection);
      }
    } else if (focusHeading) {
      root.querySelector('[data-irl-heading]')?.focus({ preventScroll: true });
    }
  }

  const actions = {
    template: controller.selectTemplate,
    schema: controller.loadSchema,
    edit: () => controller.editIdea(),
    rules: controller.backToRules,
    check: controller.checkData,
    run: controller.run,
    restore: controller.restore,
    history: controller.loadHistory,
    reuse: controller.reuseRules,
    draft: controller.returnToDraft,
    new: () => controller.editIdea(true),
  };

  root.addEventListener('click', (event) => {
    const target = event.target.closest('button[data-irl-action]');
    if (target && Object.hasOwn(actions, target.dataset.irlAction)) {
      const { irlAction, irlValue } = target.dataset;
      void actions[irlAction](irlValue);
      if (irlAction === 'template') root.querySelector('[data-irl-focus="submit-idea"]')?.focus();
    }
  });

  root.addEventListener('input', ({ target }) => {
    if (target.id === 'irl-idea') {
      controller.setIdea(target.value);
      for (const selected of root.querySelectorAll('button[aria-pressed="true"]')) {
        selected.setAttribute('aria-pressed', 'false');
      }
      root.querySelector('[data-irl-idea-feedback]')?.remove();
      root.querySelector('[data-irl-error]')?.remove();
    }
    if (target.dataset.irlOption) controller.setOption(target.dataset.irlOption, target.value);
  });

  root.addEventListener('change', ({ target }) => {
    if (target.name === 'accept-exclusions') controller.setAcceptExclusions(target.checked);
  });

  root.addEventListener('submit', (event) => {
    const form = event.target.dataset.irlForm;
    if (form === 'idea' || form === 'preflight') {
      event.preventDefault();
      void (form === 'idea' ? controller.makePlan() : controller.checkData());
    }
  });

  controller.subscribe(render);
  render(controller.getState());
  void controller.initialize();
  return controller;
}
