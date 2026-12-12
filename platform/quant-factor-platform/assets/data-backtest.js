import {mountShortBacktest} from './short-backtest.js?v=20261212-daily-state';
import {mountCoreBacktest} from './core-backtest.js?v=20261212-daily-state';
import {mountPaperInputs} from './paper-inputs-ui.js?v=20261208-archive';
import {strategySelectionName} from './strategy-labels.js';
import {STRATEGY_POOL_UPDATED} from './strategy-pool-events.js';
const root = document.querySelector('#data-backtest-view');
mountShortBacktest();
const field = (id) => root.querySelector(`#db-${id}`);
const state = { spec: null, catalog: [], loading: false, approved: null, revision: 0, preflightRevision: 0, pendingStrategyId: null, catalogRefreshRequested: false, catalogRevision: 0 };
let coreExecution=null;
state.paperInput=null;
const primaryIds = ['strategy_return', 'strategy_annual_return', 'excess_return', 'benchmark_return'];
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const clone = (value) => JSON.parse(JSON.stringify(value));

async function request(path, options = {}) {
  const {timeoutMs=30000,...fetchOptions}=options;
  const inputHeaders=fetchOptions.method==='POST'&&['runs','preflight'].includes(path)?state.paperInput?.headers()||{}:{};
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeoutMs);
  try{
    const response=await fetch(`/strategy-backtest-api/${path}`,{...fetchOptions,cache:'no-store',signal:controller.signal,headers:{'Content-Type':'application/json',...fetchOptions.headers,...inputHeaders}});
    const data=await response.json();
    if(!response.ok)throw Object.assign(new Error(data.error||`请求失败（${response.status}）`),{status:response.status,code:data.code});
    return data;
  }catch(error){if(controller.signal.aborted)throw Error('请求超时；服务器任务状态需重新查询，不会自动重新提交回测。');throw error;}
  finally{clearTimeout(timer);}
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
  for(const id of ['universe','benchmark','rebalance','selection','holdings','max-weight','end-policy'])field(id).disabled=!!strategy?.lockedStrategyRules;
  field('strategy-source').textContent=strategy?`策略ID：${strategy.id}；来源：${strategy.sources.join('；')}；${strategy.implementation}`:'项目策略池未找到所选策略';
  const adaptation=strategy?.adaptation;
  field('strategy-adaptation').textContent=adaptation?`类型：${adaptation.familyLabel}；${adaptation.statusLabel}。${strategy.canRunBacktest?(strategy.executionBoundary?.length?strategy.executionBoundary.join('；'):'按所选日期核验历史输入并执行策略。'):strategy.executionReason||'请按本路线的规则和数据缺口处理。'}`:'正在读取策略适配状态';
  field('validate').disabled=!strategy?.canConfigure;
  field('config-help').textContent=strategy?.canRunBacktest?`已接通${strategy.name}。可运行${strategy.availableRange.start}至${strategy.availableRange.end}。${strategy.lockedStrategyRules?'选股、调仓、股票池及仓位采用已确认成品配置；修改策略规则请保存并确认新成品版本。':'可单独运行或批量运行全部已接通策略。'}`:strategy?.canConfigure?'已连接项目策略定义，可先检查所选历史范围和配置。':'该策略的执行接口和专属参数尚未适配；可先检查数据。';
  if(state.paperInput?.isPaper()){
    const supported=['core_volume_price_trend_v1','kline_assisted_confirmation'].includes(strategy?.id);
    const range=state.paperInput.range();
    field('config-help').textContent=supported?`模拟盘日K输入：沪深300，所选冻结版本${range.start}至${range.end}。可单独运行，或批量运行两条已接通策略。`:'当前策略尚未接通模拟盘冻结输入，请选择核心量价或K线辅助确认。';
    field('strategy-adaptation').textContent=supported?'行情：模拟盘已发布不复权日K；历史交易/ST状态、成分、公司行动及基准：固定审计快照。保留本策略原规则，按当日及以前数据重算因子，收盘后生成信号，下一交易日开盘代理成交。':'当前策略缺少本来源的执行适配与审计，不运行其他来源代替。';
  }
  coreExecution?.updateAvailability(strategy);
  state.paperInput?.render();
  field('preflight').hidden=true;state.preflightRevision++;
}

function setForm(config) {
  field('strategy').value = config.strategy.id;
  if(![...field('universe').options].some(option=>option.value===config.universe.id)){const option=document.createElement('option');option.value=config.universe.id;option.textContent=config.universe.id==='fixed_research'?'固定名单试验（含事后选样偏差）':config.universe.id;field('universe').append(option);}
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
  field('dividend-tax').value = (config.corporateActions?.cashTaxRate ?? 0) * 100;
  if(field('fractional'))field('fractional').value=config.corporateActions?.fractionalSharePolicy||'block';
  field('slippage').value = config.costs.slippageBps;
  field('risk-free').value = config.statistics.riskFree.annualRate * 100;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  field('start').max = today;
  field('end').max = today;
  updateEndDate();
  updateBenchmarkCaption();
  updateStrategyState();
}

function readForm() {
  const c = clone(state.catalog.find(strategy=>strategy.id===field('strategy').value)?.defaultConfig||state.spec.defaultConfig);
  c.strategy = { ...(state.catalog.find(strategy=>strategy.id===field('strategy').value)?.defaultConfig?.strategy||c.strategy), id:field('strategy').value };
  c.universe.id = field('universe').value;
  c.benchmark.id = field('benchmark').value;
  c.period.start = field('start').value;
  c.period.endPolicy = field('end-policy').value;
  c.period.end = c.period.endPolicy === 'explicit' ? field('end').value : null;
  const range=state.catalog.find(row=>row.id===c.strategy.id)?.availableRanges?.find(row=>c.period.endPolicy==='explicit'&&c.period.start>=row.start&&c.period.end<=row.end&&row.universes?.includes(c.universe.id));
  if(range)c.universe.minListedTradingDays=range.minListedTradingDays;
  if(state.paperInput?.isPaper())c.universe.minListedTradingDays=60;
  c.account.initialCash = field('capital').valueAsNumber;
  c.portfolio.rebalanceEveryTradingDays = field('rebalance').valueAsNumber;
  c.portfolio.selectionCount = field('selection').valueAsNumber;
  c.portfolio.maxHoldings = field('holdings').valueAsNumber;
  c.portfolio.maxSingleWeight = field('max-weight').valueAsNumber / 100;
  c.costs.commissionRate = field('commission').valueAsNumber / 10000;
  c.costs.minimumCommission = field('min-commission').valueAsNumber;
  c.corporateActions.cashTaxRate = field('dividend-tax').valueAsNumber / 100;
  c.corporateActions.fractionalSharePolicy=field('fractional')?.value||c.corporateActions.fractionalSharePolicy;
  c.costs.slippageBps = field('slippage').valueAsNumber;
  c.statistics.riskFree.annualRate = field('risk-free').valueAsNumber / 100;
  return c;
}

function invalidate() {
  coreExecution?.invalidate();
  state.revision += 1;
  state.preflightRevision += 1;
  field('preflight').hidden = true;
  state.approved = null;
  field('export').disabled = true;
  message('参数已更改，请重新校验后导出。');
}

function renderStrategyOptions(selectedId) {
  field('strategy').replaceChildren(...state.catalog.map(row=>{const option=document.createElement('option');option.value=row.id;option.textContent=`${strategySelectionName(row.name)}${row.adaptation?.requiresFinancials?'（财报型，后续接入）':''}`;return option;}));
  if (state.catalog.some(row => row.id === selectedId)) field('strategy').value = selectedId;
}

async function refreshStrategyCatalog(strategyId = null) {
  if (strategyId) state.pendingStrategyId = strategyId;
  if (state.loading) { state.catalogRefreshRequested = true; return; }
  if (!state.spec) { if (root.classList.contains('active')) await load(); return; }
  const revision = ++state.catalogRevision;
  try {
    const catalog = await request('strategies');
    if (revision !== state.catalogRevision) return;
    const previous = field('strategy').value;
    state.catalog = catalog.strategies || [];
    renderStrategyOptions(state.pendingStrategyId || previous);
    state.pendingStrategyId = null;
    if (field('strategy').value !== previous) {
      const chosen=state.catalog.find(row=>row.id===field('strategy').value);
      if(chosen?.defaultConfig){const current=readForm(),config=clone(chosen.defaultConfig);config.account=current.account;config.costs=current.costs;config.statistics=current.statistics;if(current.period.endPolicy==='explicit'&&current.period.start>=chosen.availableRange.start&&current.period.end<=chosen.availableRange.end)config.period=current.period;setForm(config);}
      invalidate();
      updateStrategyState();
      message('已选中入池策略，请查看执行适配状态及数据检查结果。');
    }
  } catch (error) { message(`策略池同步失败：${error.message}，可刷新页面重试。`, 'error'); }
}

window.addEventListener(STRATEGY_POOL_UPDATED, () => refreshStrategyCatalog());
window.addEventListener('platform:select-backtest-strategy', event => refreshStrategyCatalog(event.detail?.strategyId));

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
    renderStrategyOptions();
    setForm(spec.defaultConfig);
    updateStrategyState();
    field('secondary-metrics').innerHTML = spec.metrics.filter((m) => !primaryIds.includes(m.id)).map((m) => `<article class="db-secondary-metric" data-db-metric="${esc(m.id)}" title="${esc(m.formula)}"><span>${esc(m.label)}</span><strong>--</strong></article>`).join('');
    field('formulas').innerHTML = spec.metrics.map((m) => `<div><dt>${esc(m.label)}</dt><dd>${esc(m.formula)}</dd></div>`).join('');
    field('fields').disabled = false;
    message(`已读取项目内 ${state.catalog.length} 条策略/模块路线。${spec.canRunBacktest?`已有${state.catalog.filter(strategy=>strategy.canRunBacktest).length}条策略接通历史回测，可批量运行并按相同区间对比。`:'可先检查策略数据和配置。'}`);
    coreExecution?.refresh();
  } catch (error) {
    state.pendingStrategyId = null;
    state.catalogRefreshRequested = false;
    state.spec = null;
    state.catalog = [];
    field('fields').disabled = true;
    field('retry').hidden = false;
    message(`配置加载失败：${error.message}`, 'error');
  } finally {
    state.loading = false;
    if (state.catalogRefreshRequested || state.pendingStrategyId) {
      state.catalogRefreshRequested = false;
      refreshStrategyCatalog();
    }
  }
}

field('form').addEventListener('input', invalidate);
field('form').addEventListener('change', () => { updateEndDate(); updateBenchmarkCaption(); });
field('strategy').addEventListener('change',()=>{
  const chosen=state.catalog.find(strategy=>strategy.id===field('strategy').value);
  if(chosen?.defaultConfig){const current=readForm(),config=clone(chosen.defaultConfig);config.account=current.account;config.costs=current.costs;config.statistics=current.statistics;
    if(current.period.endPolicy==='explicit'&&current.period.start>=chosen.availableRange.start&&current.period.end<=chosen.availableRange.end&&current.universe.id===config.universe.id)config.period=current.period;
    if(state.paperInput?.isPaper()&&['core_volume_price_trend_v1','kline_assisted_confirmation'].includes(chosen.id)){const {start,end}=state.paperInput.range();config.period={start,end,endPolicy:'explicit'};config.universe.id='csi300';config.universe.minListedTradingDays=60;}
    setForm(config);message('已载入该策略的股票池和可用区间，资金与费用设置保留。');}
  updateStrategyState();invalidate();
});
field('open-pool').addEventListener('click',()=>{document.querySelector('[data-view-target="research-strategy"]')?.click();document.querySelector('[data-subview-target="strategy-library"]')?.click();});
field('check-data').addEventListener('click',async()=>{
  const revision=++state.preflightRevision;
  field('check-data').disabled=true;field('preflight').hidden=false;field('preflight').textContent='正在检查所选策略与真实历史档案，不运行交易。';
  try{
    const result=await request('preflight',{method:'POST',body:JSON.stringify({strategyId:field('strategy').value,start:field('start').value,end:field('end-policy').value==='explicit'?field('end').value:null,universeId:field('universe').value})});
    if(revision!==state.preflightRevision)return;
    field('preflight').innerHTML=`<strong>${esc(result.strategy.name)}：${result.requiresRuntimeAudit?'可提交，运行时完整核验':result.canRunBacktest?'本策略区间检查通过':'实际回测未放行'}</strong><p>请求 ${esc(result.requestedRange.start)}—${esc(result.requestedRange.end)}。${['core_strategy_snapshot','pool_strategy_snapshot','assembled_strategy_snapshot','paper_daily_snapshot'].includes(result.archive?.scope)?`本次冻结输入包含${result.archive.files}只股票，已核对请求区间行情、状态、因子和数据哈希；股票池口径见下方说明。`:result.archive?`已有清单记录${Number(result.archive.files).toLocaleString('zh-CN')}个文件；旧清单不替代本次区间核验。`:'未找到可用快照。'}</p><ul>${result.blockers.map(row=>`<li>${esc(row.message)}</li>`).join('')}</ul><p>${esc(result.note)}</p>`;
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

state.paperInput=mountPaperInputs({field,request,getStrategyId:()=>field('strategy').value,onOpenRun:async id=>{await coreExecution.openRun(id);field('chart-title').scrollIntoView({block:'start',behavior:'smooth'});},onChange:({sourceChanged=false,reportObserved=false}={})=>{
  if(sourceChanged){invalidate();if(state.spec&&state.paperInput.isPaper()&&['core_volume_price_trend_v1','kline_assisted_confirmation'].includes(field('strategy').value)){const config=readForm(),{start,end}=state.paperInput.range();config.period={start,end,endPolicy:'explicit'};config.universe.id='csi300';config.universe.minListedTradingDays=60;setForm(config);}}
  if(state.spec&&(sourceChanged||reportObserved))updateStrategyState();
  coreExecution?.updateAvailability(state.catalog.find(row=>row.id===field('strategy').value));
}});
coreExecution=mountCoreBacktest({root,field,request,message,readForm,setForm,getState:()=>state});
state.paperInput.refresh();
new MutationObserver(() => {
  if (root.classList.contains('active')) load();
}).observe(root, { attributes: true, attributeFilter: ['class'] });
if (window.location.hash === '#data-backtest') {
  document.querySelector('[data-view-target="data-backtest"]')?.click();
}
if (root.classList.contains('active')) load();
