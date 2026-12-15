import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, realpathSync } from 'node:fs';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { spawn } from 'node:child_process';

export const SCHEMA_VERSION = 'factor-activity.v1';
export const DEFAULT_CONFIG = {
  schemaVersion: SCHEMA_VERSION, asOf: null, windows: [60, 120, 252], minCrossSection: 15,
  minPeriods: 40, trainPeriods: 252, holdoutPeriods: 60, maxCorrelation: .9,
  factors: [
    { id: 'momentum', lookback: 20, direction: 1, enabled: true },
    { id: 'reversal', lookback: 5, direction: -1, enabled: true },
    { id: 'volatility', lookback: 20, direction: -1, enabled: true },
    { id: 'volume_stability', lookback: 20, direction: -1, enabled: true },
    { id: 'liquidity', lookback: 20, direction: 1, enabled: false },
  ],
  policy: { stepDown: .2, stepUp: .1, weakConfirmations: 2, recoveryConfirmations: 3 },
  simulation: { initialCapital: null, topN: 10, commissionRate: .00025, minCommission: 5,
    sellTaxRate: .0005, slippageRate: .0005, riskBudget: .1, riskReduceAt: .06,
    riskExitAt: .09, recoveryStep: .1 },
};
const FACTORS = [
  { id: 'momentum', name: '价格动量', meaning: '过去窗口的价格涨幅，正向使用。' },
  { id: 'reversal', name: '短期反转', meaning: '过去窗口的价格涨幅，默认反向使用。' },
  { id: 'volatility', name: '低波动暴露', meaning: '过去窗口的收益波动，默认低波动得分更高。' },
  { id: 'volume_stability', name: '量能稳定暴露', meaning: '过去窗口的成交量变异系数，默认越稳定得分越高。' },
  { id: 'liquidity', name: '成交额规模', meaning: '过去窗口平均成交额的对数，不等同于市值。' },
];
const clone = (x) => structuredClone(x);
const hash = (x) => createHash('sha256').update(Buffer.isBuffer(x) || typeof x === 'string' ? x : JSON.stringify(x)).digest('hex');
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const object = (value, name) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail(`${name}须为对象。`);
  return value;
};
function keys(value, allowed, name) {
  object(value, name);
  if (Object.keys(value).some((k) => !allowed.includes(k))) throw fail(`${name}包含不支持的字段。`);
}
function number(value, name, min, max, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) throw fail(`${name}须为${min}至${max}之间的${integer ? '整数' : '数值'}。`);
}
export function validateConfig(input = {}) {
  keys(input, Object.keys(DEFAULT_CONFIG), '配置');
  if (input.policy !== undefined) keys(input.policy, Object.keys(DEFAULT_CONFIG.policy), '调权参数');
  if (input.simulation !== undefined) keys(input.simulation, Object.keys(DEFAULT_CONFIG.simulation), '模拟参数');
  const c = { ...clone(DEFAULT_CONFIG), ...input, policy: { ...DEFAULT_CONFIG.policy, ...input.policy }, simulation: { ...DEFAULT_CONFIG.simulation, ...input.simulation } };
  if (c.schemaVersion !== SCHEMA_VERSION) throw fail('配置格式版本不匹配。');
  if (c.asOf === '') c.asOf = null;
  if (c.asOf !== null) {
    const d = typeof c.asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(c.asOf) ? new Date(c.asOf + 'T00:00:00Z') : null;
    if (!d || !Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== c.asOf) throw fail('评价日期须为有效的 YYYY-MM-DD 日期。');
  }
  if (!Array.isArray(c.windows) || c.windows.length < 1 || c.windows.length > 3) throw fail('请提供一至三个递增评价窗口。');
  c.windows.forEach((v, i) => { number(v, '评价窗口', 20, 1000, true); if (i && v <= c.windows[i - 1]) throw fail('评价窗口须递增且不重复。'); });
  number(c.minPeriods, '最小成熟样本', 20, c.windows[0], true);
  number(c.minCrossSection, '最小截面股票数', 5, 200, true);
  number(c.trainPeriods, '训练期数', 60, 1000, true);
  number(c.holdoutPeriods, '留出期数', 20, 500, true);
  number(c.maxCorrelation, '重复因子阈值', .5, .9999);
  if (!Array.isArray(c.factors) || c.factors.length < 1 || c.factors.length > FACTORS.length) throw fail('请选择有明确定义的因子。');
  const ids = new Set();
  c.factors = c.factors.map((f) => {
    keys(f, ['id', 'lookback', 'direction', 'enabled'], '因子');
    if (!FACTORS.some((known) => known.id === f.id) || ids.has(f.id)) throw fail('因子未知或重复。');
    ids.add(f.id); number(f.lookback, '因子窗口', 2, 252, true);
    if (![1, -1].includes(f.direction) || typeof f.enabled !== 'boolean') throw fail('因子须明确启用状态及正负方向。');
    return { id: f.id, lookback: f.lookback, direction: f.direction, enabled: f.enabled };
  });
  if (!c.factors.some((f) => f.enabled)) throw fail('请至少启用一个因子。');
  for (const k of ['stepDown', 'stepUp']) { number(c.policy[k], k, 0, 1); if (!c.policy[k]) throw fail('单周调整上限必须大于零。'); }
  for (const k of ['weakConfirmations', 'recoveryConfirmations']) number(c.policy[k], k, 1, 20, true);
  const s = c.simulation;
  if (s.initialCapital !== null) number(s.initialCapital, '模拟资金', 1000, 1e10);
  number(s.topN, '目标持仓数', 2, 50, true);
  for (const k of ['commissionRate', 'sellTaxRate', 'slippageRate']) number(s[k], k, 0, .02);
  number(s.minCommission, '最低佣金', 0, 1000);
  if (s.riskBudget !== .1) throw fail('本轮已确认的回撤设计预算为 10%。');
  number(s.riskReduceAt, '减仓触发参数', .001, .1);
  number(s.riskExitAt, '退出触发参数', .001, .1);
  if (s.riskReduceAt >= s.riskExitAt) throw fail('减仓触发参数须低于退出参数。');
  number(s.recoveryStep, '每周仓位恢复上限', .001, 1);
  return c;
}

function read(path, fallback) {
  if (!existsSync(path)) return fallback;
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { throw fail('本地研究文件无法读取，请检查文件完整性。', 500); }
}
function write(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2)); renameSync(temporary, path);
}
async function body(req) {
  let result = '';
  for await (const chunk of req) { result += chunk; if (Buffer.byteLength(result) > 128 * 1024) throw fail('参数过大。', 413); }
  try { return object(result ? JSON.parse(result) : {}, '请求'); } catch (e) { if (e.status) throw e; throw fail('请求须为有效 JSON 对象。'); }
}

export function createFactorActivityService({ projectRoot, pythonExecutable, sendJson, researchData, supplied }) {
  const runtime = join(projectRoot, 'outputs', 'live-market-data');
  const folder = join(runtime, 'factor-activity');
  const configPath = join(folder, 'config.json'); const latestPath = join(folder, 'latest.json');
  const enginePath = join(projectRoot, 'tools', 'factor_activity_engine.py');
  const simulationPath = join(projectRoot, 'tools', 'factor_activity_simulation.py');
  const evidencePath = join(projectRoot, 'tools', 'factor_strategy_evidence.py');
  const snapshotLoaderPath = join(projectRoot, 'tools', 'research_data_snapshot.py');
  const serviceHash = hash(readFileSync(new URL(import.meta.url)));
  let running = false;
  function current() {
    const saved = read(configPath, null);
    const config = validateConfig(saved?.config || {});
    return { config, revision: saved?.revision || 0, configHash: hash(config) };
  }
  function snapshotPath() {
    const path = read(join(runtime, 'status.json'), {})?.last_success?.snapshot;
    if (!path) return null;
    if (typeof path !== 'string') throw fail('行情快照路径无效。');
    const full = resolve(projectRoot, path); const outputs = resolve(projectRoot, 'outputs');
    const contained = (base, target) => { const rel = relative(base, target); return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel); };
    if (!contained(outputs, full) || (existsSync(full) && !contained(realpathSync(outputs), realpathSync(full)))) throw fail('行情快照须位于本项目 outputs 目录内。');
    return full;
  }
  function dataSignature(marketData) {
    if (marketData) {
      if (!researchData) throw fail('真实行情快照服务不可用。', 503);
      return researchData.signature(marketData);
    }
    const path = snapshotPath();
    const calendar = join(runtime, 'calendar.json');
    return hash({ path, data: path && existsSync(path) ? hash(readFileSync(path)) : null, calendar: existsSync(calendar) ? hash(readFileSync(calendar)) : null });
  }
  function engineHash() {
    return hash([enginePath, simulationPath, evidencePath, snapshotLoaderPath].map((p) => [relative(projectRoot, p), existsSync(p) ? hash(readFileSync(p)) : null]));
  }
  function dataSummary() {
    const last = read(join(runtime, 'status.json'), {})?.last_success || {};
    const path = snapshotPath();
    return { available: Boolean(path && existsSync(path)), assets: last.stocks ?? null, rows: last.rows ?? null,
      source: '本地日线跟踪池', path: path ? relative(projectRoot, path) : null, firstDate: null,
      lastDate: last.data_date || null, calendarAvailable: existsSync(join(runtime, 'calendar.json')),
      limitations: ['当前股票池为研究时选定的跟踪池，非历史时点全市场成分。', '滚动窗口和调整规则为待验证参数；研究模拟不代表实际成交。'] };
  }
  function getReport(id) {
    const runId = id || read(latestPath, {})?.runId;
    if (!runId) return null;
    if (!/^fa_[a-f\d-]{36}$/.test(runId)) throw fail('研究快照标识无效。');
    const report = read(join(folder, `${runId}.json`), null);
    if (!report) throw fail('研究快照不存在。', 404);
    return report;
  }
  function wrap(report) {
    if (!report) return { report: null, stale: false, staleReasons: [], running };
    const reasons = [];
    if (report.configHash !== current().configHash) reasons.push('研究参数已变化');
    try {
      const marketData = report.marketData ? researchData?.resolveInput('factor-activity', report.marketData, current().config) : undefined;
      if (report.marketData && !marketData) throw fail('真实行情快照服务不可用。');
      if (report.sourceSignature !== dataSignature(marketData)) reasons.push('行情或交易日历已变化');
    } catch { reasons.push('行情快照不可用或与当前股票池不一致'); }
    if (report.engineHash !== engineHash()) reasons.push('计算引擎已变化');
    if (report.serviceHash !== hash(readFileSync(new URL(import.meta.url)))) reasons.push('研究服务已变化，需要重启后重算');
    return { report, stale: Boolean(reasons.length), staleReasons: reasons, running };
  }
  async function calculate(config, marketData) {
    if (!existsSync(enginePath)) throw fail('活性计算模块尚未安装。', 503);
    return new Promise((resolveResult, reject) => {
      const child = spawn(pythonExecutable, [enginePath], { cwd: projectRoot, env: { ...process.env, OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1', VECLIB_MAXIMUM_THREADS: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = ''; let exceeded = false; let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, 240000);
      child.stdout.on('data', (chunk) => { stdout += chunk; if (stdout.length > 48 * 1024 * 1024) { exceeded = true; child.kill('SIGTERM'); } });
      child.stderr.on('data', (chunk) => { if (stderr.length < 4000) stderr += chunk; });
      child.on('error', () => { clearTimeout(timer); reject(fail('无法启动活性计算环境。', 503)); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (timedOut) return reject(fail('计算超时，请缩小研究范围。', 504));
        if (exceeded) return reject(fail('研究结果过大。', 413));
        if (code !== 0) {
          try {
            const failure = JSON.parse(stdout);
            if (failure?.status === 'error' && typeof failure.error === 'string') return reject(fail(`活性计算失败：${failure.error.slice(0, 800)}`, 422));
          } catch { /* Malformed output is an execution failure, not a validated data error. */ }
          return reject(fail(`活性计算失败：${stderr.trim().slice(-800) || '请检查数据和配置。'}`, 500));
        }
        try {
          const value = JSON.parse(stdout);
          const plain = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
          if (!plain(value) || !['ok', 'insufficient_data'].includes(value.status) || !/^\d{4}-\d{2}-\d{2}$/.test(value.asOf || '')
            || !plain(value.data) || !plain(value.training) || !Array.isArray(value.factors) || !Array.isArray(value.decisions)
            || !Array.isArray(value.warnings) || !plain(value.simulation) || !Array.isArray(value.simulation.groups)
            || !['ok', 'needs_capital', 'insufficient_data', 'incomplete_data', 'unavailable', 'requires_review'].includes(value.simulation.status)) throw Error('invalid report');
          resolveResult(value);
        } catch { reject(fail('活性计算未返回完整的研究结果。', 500)); }
      });
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify({ action: 'analyze', projectRoot, config, ...(marketData ? { marketData } : {}) }));
    });
  }
  return async (req, res, pathname) => {
    if (!pathname.startsWith('/factor-activity-api/')) return false;
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      if (pathname === '/factor-activity-api/schema' && req.method === 'GET') {
        sendJson(res, { schemaVersion: SCHEMA_VERSION, defaults: clone(DEFAULT_CONFIG), factors: FACTORS, dataSummary: dataSummary(),
          capabilities: { horizon: 10, auxiliaryHorizons: [5, 20], weeklyRebalance: true, midweekRiskReduction: true, riskBudget: .1, mode: 'research_only', calibrated: false, liveTrading: false } }); return true;
      }
      if (pathname === '/factor-activity-api/config' && req.method === 'GET') { sendJson(res, current()); return true; }
      if (pathname === '/factor-activity-api/parameter-trials' && req.method === 'GET') {
        const report = read(join(folder, 'parameter-trials-latest.json'), null), reasons = [];
        if (report) {
          const source = snapshotPath();
          if (!source || !existsSync(source) || report.sourceHash !== hash(readFileSync(source))) reasons.push('行情快照已变化');
          const calendar = join(runtime, 'calendar.json');
          if (!existsSync(calendar) || report.calendarHash !== hash(readFileSync(calendar))) reasons.push('交易日历已变化');
          try { if (hash(validateConfig(report.baseConfig)) !== current().configHash) reasons.push('基线参数已变化'); }
          catch { reasons.push('试验缺少有效基线参数'); }
          if (report.engineHash !== hash(readFileSync(enginePath))) reasons.push('训练、因子或调权主引擎已变化');
          if (report.simulationHash && report.simulationHash !== hash(readFileSync(simulationPath))) reasons.push('研究撮合规则已变化');
          if (existsSync(evidencePath) && report.evidenceHash !== hash(readFileSync(evidencePath))) reasons.push('策略证据核验规则已变化');
        }
        sendJson(res, { report, stale: Boolean(reasons.length), staleReasons: reasons }); return true;
      }
      if (pathname === '/factor-activity-api/config' && req.method === 'PUT') {
        if (running) throw fail('研究计算中，请完成后保存。', 409);
        const input = await body(req);
        if (running) throw fail('研究计算中，请完成后保存。', 409);
        const before = current();
        if (input.revision !== before.revision) throw fail('参数版本已变化，请刷新后保存。', 409);
        const config = validateConfig(input.config); const configHash = hash(config);
        const saved = { config, configHash, revision: before.revision + (configHash === before.configHash ? 0 : 1) };
        mkdirSync(folder, { recursive: true }); write(configPath, saved); sendJson(res, saved); return true;
      }
      if (pathname === '/factor-activity-api/run' && req.method === 'POST') {
        if (running) throw fail('已有活性研究正在计算。', 409);
        const input = await body(req);
        if (running) throw fail('已有活性研究正在计算。', 409);
        const state = current();
        if (input.revision !== state.revision) throw fail('参数版本已变化，请重新读取后计算。', 409);
        if (input.configHash !== undefined && input.configHash !== state.configHash) throw fail('参数指纹已变化，请重新保存后计算。', 409);
        const explicitData = Object.hasOwn(input, 'marketData');
        if (explicitData && !researchData) throw fail('真实行情快照服务不可用，请重启平台。', 503);
        const marketData = explicitData ? researchData.resolveInput('factor-activity', input.marketData, state.config) : undefined;
        if (serviceHash !== hash(readFileSync(new URL(import.meta.url)))) throw fail('服务代码已更新，请重启后计算。', 409);
        running = true;
        try {
          const sourceSignature = dataSignature(marketData); const implementation = engineHash();
          const result = await calculate(state.config, marketData);
          const latest = current();
          if (latest.revision !== state.revision || latest.configHash !== state.configHash) throw fail('计算期间研究参数发生变化，请重新计算。', 409);
          if (marketData) {
            try { researchData.resolveInput('factor-activity', marketData, latest.config); }
            catch { throw fail('计算期间研究股票池或行情快照发生变化，请重新拉取并计算。', 409); }
          }
          if (sourceSignature !== dataSignature(marketData) || implementation !== engineHash()) throw fail('计算期间行情或引擎发生变化，请重新计算。', 409);
          const report = { ...result, runId: `fa_${randomUUID()}`, schemaVersion: SCHEMA_VERSION, config: state.config,
            configHash: state.configHash, revision: state.revision, createdAt: new Date().toISOString(), sourceSignature, engineHash: implementation, serviceHash,
            ...(marketData ? { marketData } : {}) };
          mkdirSync(folder, { recursive: true }); write(join(folder, `${report.runId}.json`), report); write(latestPath, { runId: report.runId });
          if (report.status === 'ok') supplied?.('因子活性',marketData?.sourceLabel || '本地日线跟踪池',marketData?.snapshotId || report.sourceSignature);
          sendJson(res, { report, stale: false, staleReasons: [], running: false });
        } finally { running = false; }
        return true;
      }
      if (pathname === '/factor-activity-api/result' && req.method === 'GET') { sendJson(res, wrap(getReport(url.searchParams.get('runId')))); return true; }
      if (pathname === '/factor-activity-api/download' && req.method === 'GET') {
        const report = getReport(url.searchParams.get('runId'));
        if (!report) throw fail('尚无可下载的研究快照。', 404);
        if (wrap(report).stale) throw fail('该研究快照已过期，请重新运行后下载。', 409);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="${report.runId}.json"` }); res.end(JSON.stringify(report, null, 2)); return true;
      }
      throw fail('研究接口不存在或请求方式不支持。', 404);
    } catch (error) { sendJson(res, { error: error.message || '活性研究请求失败。' }, error.status || 500); }
    return true;
  };
}
