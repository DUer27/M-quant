const API = '/research-data-api';
const SOURCES = [
  ['published', '采集中心已发布日线'],
  ['sina', '新浪'],
  ['legacy', '旧缓存（legacy）'],
];
const labels = new Map([...SOURCES, ['eastmoney', '东方财富'], ['tencent', '腾讯']]);
const selectableSources = new Set(SOURCES.map(([id]) => id));
const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

export function researchReportData(report) {
  if (!report) return null;
  const data = report.data || {};
  const snapshot = report.marketData;
  const assets = data.assets ?? data.loadedAssets;
  return {
    source: snapshot?.source || 'legacy',
    sourceLabel: snapshot?.sourceLabel,
    snapshotId: snapshot?.snapshotId,
    snapshotLastDate: snapshot?.lastDate,
    lastDate: data.lastDate ?? data.rawEnd,
    assets,
    coverage: { completed: assets, requested: data.requestedAssets ?? snapshot?.coverage?.requested },
  };
}

export function researchDataFacts(snapshot = {}, source = snapshot.source) {
  const coverage = snapshot.coverage || {};
  return [
    ['来源', labels.get(source) || snapshot.sourceLabel || '—'],
    ['行情截止', snapshot.lastDate || '—'],
    ['股票覆盖', Number.isInteger(coverage.completed) && Number.isInteger(coverage.requested)
      ? `${coverage.completed} / ${coverage.requested} 只`
      : Number.isInteger(snapshot.assets) ? `${snapshot.assets} 只` : '—'],
    ...(snapshot.snapshotLastDate && snapshot.snapshotLastDate !== snapshot.lastDate
      ? [['存档快照末日', snapshot.snapshotLastDate]] : []),
  ];
}

export function createResearchMarketDataController({
  scope, save, run, fetchImpl = globalThis.fetch, storage, delay = wait, onChange = () => {},
}) {
  const key = `mquant.research-market-data.${scope}`;
  let source = scope === 'factor-activity' ? 'published' : 'sina';
  try {
    storage ??= globalThis.localStorage;
    const preferred = storage?.getItem(key);
    if (selectableSources.has(preferred)) source = preferred;
    else if (preferred) { source = 'sina'; storage?.setItem(key, source); }
  } catch { /* Source selection still works for this page without storage. */ }

  const state = { source, providers: [], ready: null, publication: null, job: null, busy: false, phase: 'idle', error: '' };
  let statusVersion = 0;
  const getState = () => ({ ...state });
  const emit = () => onChange(getState());
  const update = values => { Object.assign(state, values); emit(); };
  const matches = (value, selected) => value?.scope === scope && value?.source === selected;

  async function request(path, selected, body) {
    const options = body === undefined ? { cache: 'no-store' }
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    const response = await fetchImpl(path, options);
    let payload;
    try { payload = await response.json(); }
    catch { throw new Error(`本地行情服务返回了无法读取的结果（${response.status}）。`); }
    if (!response.ok) throw new Error(payload.error || payload.message || `行情请求失败（${response.status}）。`);
    if (!matches(payload, selected)) throw new Error('行情状态与所选研究及来源不一致。');
    return payload;
  }

  const readStatus = selected => request(`/api/warehouse/read/research?${new URLSearchParams({ scope, source: selected })}`, selected);
  function applyStatus(payload, extra = {}) {
    const { source: selected, job, ready } = payload;
    update({
      providers: Array.isArray(payload.providers) ? payload.providers : [],
      ready: matches(ready, selected) && ready.snapshotId ? ready : null,
      publication: matches(payload.publication, selected) ? payload.publication : null,
      job: matches(job, selected) ? job : null,
      ...extra,
    });
  }

  async function refreshStatus() {
    if (state.busy || state.source === 'legacy') return;
    const version = ++statusVersion;
    const selected = state.source;
    update({ phase: 'reading', error: '' });
    try {
      const payload = await readStatus(selected);
      if (version !== statusVersion) return;
      applyStatus(payload, { phase: 'idle' });
    } catch (error) {
      if (version === statusVersion) update({ phase: 'error', error: error.message });
    }
  }

  async function select(selected) {
    if (state.busy || !selectableSources.has(selected) || selected === state.source) return;
    statusVersion++;
    try { storage?.setItem(key, selected); } catch { /* This page retains its selection. */ }
    update({ source: selected, ready: null, publication: null, job: null, phase: 'idle', error: '' });
    await refreshStatus();
  }

  async function fetchSnapshot(selected, saved) {
    update({ phase: 'fetching', job: null });
    let payload = await request(API + '/refresh', selected, { scope, source: selected, revision: saved.revision, configHash: saved.configHash });
    const jobId = payload.job?.jobId;
    if (!jobId) throw new Error('行情服务未返回取数任务标识。');
    const deadline = Date.now() + 31 * 60 * 1000;
    while (true) {
      const job = payload.job;
      if (job?.jobId !== jobId || !matches(job, selected)) throw new Error('行情取数任务标识已变化，请重新检查快照状态。');
      applyStatus(payload);
      if (job.state === 'failed') throw new Error(job.error || '本次取数失败，请查看失败明细。');
      if (job.state === 'succeeded') {
        if (!job.snapshotId || state.ready?.snapshotId !== job.snapshotId) throw new Error('本次任务的已核验行情快照不可用。');
        return state.ready;
      }
      if (job.state !== 'running') throw new Error('行情服务返回了未知的取数任务状态。');
      if (Date.now() >= deadline) throw new Error('等待取数超时，请重新检查本地行情状态。');
      await delay(1500);
      payload = await readStatus(selected);
    }
  }

  async function calculate({ cached = false } = {}) {
    if (state.busy) return;
    const selected = state.source;
    const pinned = cached ? state.ready : null;
    statusVersion++;
    update({ phase: 'saving', busy: true, error: '' });
    try {
      const provider = state.providers.find(value => value.id === selected);
      if (!cached && provider?.available === false && selected !== 'legacy') {
        throw new Error(provider.reason || '此来源当前不可用于本次研究。');
      }
      if (cached && !pinned) throw new Error('当前来源没有可重算的已核验快照。');
      const saved = await save();
      if (!saved) throw new Error('请先保存有效的研究参数。');
      let snapshot;
      if (selected !== 'legacy') {
        if (!Number.isInteger(saved.revision) || !saved.configHash) throw new Error('保存结果缺少研究参数版本，请重新读取参数。');
        if (cached) {
          applyStatus(await readStatus(selected));
          if (state.ready?.snapshotId !== pinned.snapshotId) throw new Error('已核验快照已变化，请核对日期与覆盖后重试。');
          snapshot = pinned;
        } else {
          snapshot = await fetchSnapshot(selected, saved);
        }
      }
      update({ phase: 'calculating' });
      const input = { revision: saved.revision };
      if (snapshot) input.marketData = { snapshotId: snapshot.snapshotId, source: selected };
      if (scope === 'return-mapping' && selected === 'legacy') input.legacy = true;
      const result = await run(input);
      update({ phase: 'done' });
      return result;
    } catch (error) {
      update({ phase: 'error', error: error.message });
      throw error;
    } finally {
      update({ busy: false });
    }
  }

  return { getState, select, refreshStatus, calculate };
}

export function mountResearchMarketDataPanel(root, {
  controller, isModelBusy, canCalculate, prepare, getLegacyData, getReportData, calculationStatus = () => '',
}) {
  root.innerHTML = `<section class="research-market-data" aria-label="研究行情">
    <h3>研究行情</h3>
    <div class="research-market-data-controls">
      <label>行情来源<select data-research-source>${SOURCES.map(([id, label]) => `<option value="${id}">${label}</option>`).join('')}</select></label>
      <button type="button" class="primary" data-research-fetch>拉取并计算</button>
      <button type="button" data-research-reuse hidden>使用已核验快照重算</button>
    </div>
    <dl class="research-market-data-facts">
      <div><dt>来源</dt><dd>—</dd></div>
      <div><dt data-research-cutoff-label>快照行情截止</dt><dd>—</dd></div>
      <div><dt>股票覆盖</dt><dd>—</dd></div>
    </dl>
    <p class="research-market-data-report" hidden></p>
    <p class="research-market-data-status" role="status" aria-live="polite"></p>
    <details class="research-market-data-failures" hidden><summary>查看取数失败明细</summary><ul></ul></details>
  </section>`;

  const panel = root.firstElementChild;
  const picker = panel.querySelector('[data-research-source]');
  panel.addEventListener('collection:source',async event=>{
    const selected=event.detail;
    if(!['published','sina'].includes(selected))return;
    const state=controller.getState();
    if(state.busy||isModelBusy())return;
    if(state.source===selected)await controller.refreshStatus();
    else await controller.select(selected);
  });
  const controls = panel.querySelector('.research-market-data-controls');
  const primary = panel.querySelector('[data-research-fetch]');
  const reuse = panel.querySelector('[data-research-reuse]');
  const facts = panel.querySelectorAll('.research-market-data-facts dd');
  const cutoffLabel = panel.querySelector('[data-research-cutoff-label]');
  const reportNote = panel.querySelector('.research-market-data-report');
  const message = panel.querySelector('.research-market-data-status');
  const failures = panel.querySelector('.research-market-data-failures');
  const failedStocks = failures.querySelector('ul');

  function render() {
    const { source, phase, busy, error, job, ready, publication, providers } = controller.getState();
    const legacy = source === 'legacy';
    const published = source === 'published';
    const provider = providers.find(value => value.id === source);
    const unavailable = !legacy && provider?.available === false;
    const locked = busy || isModelBusy();
    const blocked = locked || !canCalculate();

    picker.value = source;
    picker.disabled = locked;
    primary.textContent = legacy ? '使用旧缓存计算' : published ? '使用已发布日线计算' : '拉取并计算';
    primary.disabled = blocked || unavailable;
    reuse.textContent = ready?.lastDate ? `使用已核验快照重算（${ready.lastDate}）` : '使用已核验快照重算';
    reuse.hidden = legacy || !ready;
    reuse.disabled = blocked;
    controls.setAttribute('aria-busy', String(busy));

    const snapshot = (legacy ? getLegacyData() : ready || (published ? publication : null)) || {};
    cutoffLabel.textContent = legacy ? '行情截止' : published && !ready ? '待核验行情截止' : '快照行情截止';
    researchDataFacts(snapshot, source).forEach(([, value], index) => { facts[index].textContent = value; });
    const report = getReportData();
    const matchesSelection = report?.source === source && report.lastDate === snapshot.lastDate
      && (legacy || report.snapshotId === ready?.snapshotId);
    reportNote.hidden = !report || matchesSelection;
    if (!reportNote.hidden) {
      const [[, actualSource], [, actualEnd], [, actualCoverage]] = researchDataFacts(report);
      reportNote.textContent = `当前报告使用 ${actualSource} · 计算行情截止 ${actualEnd} · ${actualCoverage}`;
    }

    const progress = job?.progress;
    const progressText = progress && Number.isInteger(progress.requested)
      ? `已取得 ${progress.completed} / ${progress.requested} 只${progress.failed ? `，失败 ${progress.failed} 只` : ''}${progress.currentCode && job.state === 'running' ? `，最近处理 ${progress.currentCode}` : ''}`
      : '';
    const messages = {
      reading: '正在读取本地行情状态…',
      saving: '正在保存当前研究参数…',
      fetching: published ? `正在本地核验已发布日线${progressText ? `，${progressText}` : '…'}`
        : `正在从${labels.get(source)}拉取日线${progressText ? `，${progressText}` : '…'}`,
      calculating: `正在使用${legacy ? '旧缓存' : `${snapshot.lastDate} 的已核验快照`}计算…`,
      done: calculationStatus() || '计算已返回，请查看结果。',
    };
    let status = messages[phase];
    if (error || unavailable) status = error || provider.reason || '此来源当前不可用。';
    else if (!status && job?.state === 'running') status = `本地已有${published ? '核验' : '取数'}任务${progressText ? `，${progressText}` : '。'}`;
    else if (!status && job?.state === 'failed') status = `上次${published ? '本地核验' : '取数'}失败，${job.error || progressText || '请查看失败明细。'}`;
    if (error && job?.state === 'failed' && job.error === error && progressText) status += ` ${progressText}。`;
    message.dataset.tone = error || unavailable || (phase === 'idle' && job?.state === 'failed') ? 'error' : '';
    message.textContent = status || (legacy ? '旧缓存沿用原本的本地数据口径。' : ready ? '已核验快照可重算。'
      : published ? '核验采集中心已完整发布的前复权日线，不联网取数。' : '此来源暂无已核验快照。');

    const missingCodes = published && unavailable && Array.isArray(publication?.missingCodes) ? publication.missingCodes : [];
    const rows = job?.state === 'failed' && Array.isArray(progress?.failures) ? progress.failures
      : missingCodes.map(code => ({ code, error: '当前发布缺少此股票，不能自动替换研究池。' }));
    failures.querySelector('summary').textContent = missingCodes.length ? '查看缺失股票明细' : '查看取数失败明细';
    failedStocks.replaceChildren(...rows.map(row => {
      const item = root.ownerDocument.createElement('li');
      item.textContent = [row.code, row.name, row.error].filter(Boolean).join(' · ');
      return item;
    }));
    failures.hidden = rows.length === 0;
    if (failures.hidden) failures.open = false;
  }

  picker.addEventListener('change', () => controller.select(picker.value));
  const calculate = cached => {
    if (prepare()) void controller.calculate({ cached }).catch(() => {});
  };
  primary.addEventListener('click', () => calculate(false));
  reuse.addEventListener('click', () => calculate(true));
  render();
  return render;
}
