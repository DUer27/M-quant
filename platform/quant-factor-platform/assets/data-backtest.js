import {mountShortBacktest} from './short-backtest.js';
const root = document.querySelector('#data-backtest-view');
mountShortBacktest();
const field = (id) => root.querySelector(`#db-${id}`);
const state = { spec: null, catalog: [], loading: false, approved: null, revision: 0, preflightRevision: 0 };
const primaryIds = ['strategy_return', 'strategy_annual_return', 'excess_return', 'benchmark_return'];
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const clone = (value) => JSON.parse(JSON.stringify(value));

async function request(path, options = {}) {
  const response = await fetch(`/strategy-backtest-api/${path}`, { ...options, headers: { 'Content-Type': 'application/json', ...options.headers } });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）`);
  return data;
}

function message(text, tone = '') {
  field('message').textContent = text;
  field('message').dataset.tone = tone;
}

function updateEndDate() {
  const explicit = field('end-policy').value === 'explicit';
  field('end-row').hidden = !explicit;
  field('end').disabled = !explicit;
  field('end').required = explicit;
  field('end').min = field('start').value || '2009-01-01';
}

function updateBenchmarkCaption() {
  field('benchmark-caption').textContent = field('benchmark').selectedOptions[0].textContent;
}

function updateStrategyState(){
  const strategy=state.catalog.find(row=>row.id===field('strategy').value);
  field('strategy-source').textContent=strategy?`策略ID：${strategy.id}；来源：${strategy.sources.join('；')}；${strategy.implementation}`:'项目策略池未找到所选策略';
  const adaptation=strategy?.adaptation;
  field('strategy-adaptation').textContent=adaptation?`类型：${adaptation.familyLabel}；${adaptation.statusLabel}。${adaptation.requiresFinancials?'财报策略定义已保留；首版不读取财报，后续经独立财报接口接入。':adaptation.localAdapterReady?'当前只生成候选排序与调仓信号；尚未连接本策略的历史因子提供者和账户撮合，不产生收益。':'本路线仍需独立实现策略规则和数据提供者。'}`:'正在读取策略适配状态';
  field('validate').disabled=!strategy?.canConfigure;
  field('config-help').textContent=strategy?.canConfigure?'已连接项目策略定义。可检查历史档案并校验配置；实际交易运行仍未开放。':'该策略的执行接口和专属参数尚未适配；下方账户参数为模板，可先检查数据，不能据此生成回测结果。';
  field('preflight').hidden=true;state.preflightRevision++;
}

function setForm(config) {
  field('strategy').value = config.strategy.id;
  field('universe').value = config.universe.id;
  field('benchmark').value = config.benchmark.id;
  field('start').value = config.period.start;
  field('end-policy').value = config.period.endPolicy;
  field('end').value = config.period.end || '';
  field('capital').value = config.account.initialCash;
  field('rebalance').value = config.portfolio.rebalanceEveryTradingDays;
  field('selection').value = config.portfolio.selectionCount;
  field('holdings').value = config.portfolio.maxHoldings;
  field('max-weight').value = config.portfolio.maxSingleWeight * 100;
  field('commission').value = config.costs.commissionRate * 10000;
  field('min-commission').value = config.costs.minimumCommission;
  field('slippage').value = config.costs.slippageBps;
  field('risk-free').value = config.statistics.riskFree.annualRate * 100;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  field('start').max = today;
  field('end').max = today;
  updateEndDate();
  updateBenchmarkCaption();
}

function readForm() {
  const c = clone(state.spec.defaultConfig);
  c.strategy.id = field('strategy').value;
  c.universe.id = field('universe').value;
  c.benchmark.id = field('benchmark').value;
  c.period.start = field('start').value;
  c.period.endPolicy = field('end-policy').value;
  c.period.end = c.period.endPolicy === 'explicit' ? field('end').value : null;
  c.account.initialCash = field('capital').valueAsNumber;
  c.portfolio.rebalanceEveryTradingDays = field('rebalance').valueAsNumber;
  c.portfolio.selectionCount = field('selection').valueAsNumber;
  c.portfolio.maxHoldings = field('holdings').valueAsNumber;
  c.portfolio.maxSingleWeight = field('max-weight').valueAsNumber / 100;
  c.costs.commissionRate = field('commission').valueAsNumber / 10000;
  c.costs.minimumCommission = field('min-commission').valueAsNumber;
  c.costs.slippageBps = field('slippage').valueAsNumber;
  c.statistics.riskFree.annualRate = field('risk-free').valueAsNumber / 100;
  return c;
}

function invalidate() {
  state.revision += 1;
  state.preflightRevision += 1;
  field('preflight').hidden = true;
  state.approved = null;
  field('export').disabled = true;
  message('参数已更改，请重新校验后导出。');
}

async function load() {
  if (state.loading || state.spec) return;
  state.loading = true;
  field('retry').hidden = true;
  message('正在加载回测参数…');
  try {
    const [spec,catalog] = await Promise.all([request('spec'),request('strategies')]);
    state.spec = spec;
    state.catalog=catalog.strategies||[];
    if(!state.catalog.length)throw Error('项目策略池未返回策略，请检查策略来源');
    field('strategy').replaceChildren(...state.catalog.map(row=>{const option=document.createElement('option');option.value=row.id;option.textContent=`${row.name}${row.adaptation?.requiresFinancials?'（财报型，后续接入）':''}`;return option;}));
    setForm(spec.defaultConfig);
    updateStrategyState();
    field('secondary-metrics').innerHTML = spec.metrics.filter((m) => !primaryIds.includes(m.id)).map((m) => `<article class="db-secondary-metric" data-db-metric="${esc(m.id)}" title="${esc(m.formula)}"><span>${esc(m.label)}</span><strong>--</strong></article>`).join('');
    field('formulas').innerHTML = spec.metrics.map((m) => `<div><dt>${esc(m.label)}</dt><dd>${esc(m.formula)}</dd></div>`).join('');
    field('fields').disabled = false;
    message(`已读取项目内 ${state.catalog.length} 条策略/模块路线。先适配日线量价，财报接口已预留；策略池正式回测仍待接通。`);
  } catch (error) {
    state.spec = null;
    state.catalog = [];
    field('fields').disabled = true;
    field('retry').hidden = false;
    message(`配置加载失败：${error.message}`, 'error');
  } finally {
    state.loading = false;
  }
}

field('form').addEventListener('input', invalidate);
field('form').addEventListener('change', () => { updateEndDate(); updateBenchmarkCaption(); });
field('strategy').addEventListener('change',updateStrategyState);
field('open-pool').addEventListener('click',()=>{document.querySelector('[data-view-target="research-strategy"]')?.click();document.querySelector('[data-subview-target="strategy-library"]')?.click();});
field('check-data').addEventListener('click',async()=>{
  const revision=++state.preflightRevision;
  field('check-data').disabled=true;field('preflight').hidden=false;field('preflight').textContent='正在检查所选策略与真实历史档案，不运行交易。';
  try{
    const result=await request('preflight',{method:'POST',body:JSON.stringify({strategyId:field('strategy').value,start:field('start').value,end:field('end-policy').value==='explicit'?field('end').value:null})});
    if(revision!==state.preflightRevision)return;
    field('preflight').innerHTML=`<strong>${esc(result.strategy.name)}：实际回测未放行</strong><p>请求 ${esc(result.requestedRange.start)}—${esc(result.requestedRange.end)}。${result.archive?`完成清单记载 ${Number(result.archive.files).toLocaleString('zh-CN')} 个行情文件、${Number(result.archive.rows).toLocaleString('zh-CN')} 条记录；这是整个档案的历史核验数量，本次没有重新验证全量文件或所选区间完整性。`:'未找到已核验档案。'}</p><ul>${result.blockers.map(row=>`<li>${esc(row.message)}</li>`).join('')}</ul><p>${esc(result.note)}</p>`;
  }catch(error){if(revision===state.preflightRevision)field('preflight').textContent='检查失败：'+error.message;}
  finally{field('check-data').disabled=false;}
});
field('retry').addEventListener('click', load);
field('reset').addEventListener('click', () => {
  setForm(state.spec.defaultConfig);
  updateStrategyState();
  invalidate();
  message('已恢复默认参数，请校验后导出。');
});

field('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!state.spec || !field('form').reportValidity()) return;
  const revision = state.revision;
  field('validate').disabled = true;
  field('validate').textContent = '正在校验…';
  field('export').disabled = true;
  state.approved = null;
  message('正在校验日期、仓位和费用参数…');
  try {
    const result = await request('validate-config', { method: 'POST', body: JSON.stringify(readForm()) });
    if (state.revision !== revision) { message('校验期间参数已更改，请重新校验。'); return; }
    state.approved = result;
    field('export').disabled = false;
    message('参数校验通过，可以导出配置。行情覆盖与实际收益将在运行回测时检查。', 'success');
  } catch (error) {
    message(`参数校验未通过：${error.message}`, 'error');
    field('form').querySelector('.db-advanced').open = true;
  } finally {
    field('validate').disabled = false;
    field('validate').textContent = '校验参数';
  }
});

field('export').addEventListener('click', () => {
  if (!state.approved) return;
  const exported = { kind: 'backtest_configuration', contractVersion: state.approved.contractVersion, configHash: state.approved.configHash, config: state.approved.config };
  const url = URL.createObjectURL(new Blob([`${JSON.stringify(exported, null, 2)}\n`], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `m-quant-backtest-config-${state.approved.configHash.slice(0, 10)}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

root.querySelectorAll('[data-db-chart]').forEach((button) => button.addEventListener('click', () => {
  root.querySelectorAll('[data-db-chart]').forEach((item) => {
    item.classList.toggle('active', item === button);
    item.setAttribute('aria-selected', String(item === button));
  });
  const isReturn = button.dataset.dbChart === 'return';
  field('chart-title').textContent = isReturn ? '收益表现' : '回撤表现';
  field('chart-empty-title').textContent = isReturn ? '等待首次回测' : '暂无回撤数据';
  field('chart-empty-text').textContent = isReturn ? '运行后将在这里对比策略、基准和超额收益。' : '运行后将在这里展示策略与超额收益的回撤。';
}));

const detailMessages = { year: '完成回测后展示各年度的策略收益与基准收益。', month: '完成回测后展示月度收益和区间表现。', trades: '完成回测后展示成交时间、买卖方向、价格及逐项税费。' };
root.querySelectorAll('[data-db-detail]').forEach((button) => button.addEventListener('click', () => {
  root.querySelectorAll('[data-db-detail]').forEach((item) => {
    item.classList.toggle('active', item === button);
    item.setAttribute('aria-selected', String(item === button));
  });
  field('detail-empty').textContent = detailMessages[button.dataset.dbDetail];
}));

field('open-log').addEventListener('click', () => field('log-dialog').showModal());
field('close-log').addEventListener('click', () => field('log-dialog').close());

new MutationObserver(() => {
  if (root.classList.contains('active')) load();
}).observe(root, { attributes: true, attributeFilter: ['class'] });
if (window.location.hash === '#data-backtest') {
  document.querySelector('[data-view-target="data-backtest"]')?.click();
}
if (root.classList.contains('active')) load();
