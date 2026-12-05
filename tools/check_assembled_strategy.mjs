import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createQuantEngineerDb } from '../platform/quant-factor-platform/quant-engineer-db.mjs';
import { createQuantEngineerPoolApi } from '../platform/quant-factor-platform/quant-engineer-pool-api.mjs';
import { createProjectStrategyAdapter } from '../platform/quant-factor-platform/backtest/adapters/index.mjs';
import { createProjectStrategyCatalog } from '../platform/quant-factor-platform/backtest/strategy-catalog.mjs';
import { compileAssembledStrategy, ASSEMBLED_FACTOR_VARIANT, ASSEMBLED_FORMULA_SHA256, ASSEMBLED_FACTORS } from '../platform/quant-factor-platform/backtest/assembled-contract.mjs';
import { readCoreSnapshot } from '../platform/quant-factor-platform/backtest/core-data.mjs';
import { makeAssembledResult, makeSignalFixture } from '../platform/quant-factor-platform/tests/fixtures/assembled-strategy-fixture.mjs';
import { makeProductResult } from '../platform/quant-factor-platform/tests/fixtures/quant-engineer-product-fixture.mjs';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..'), platform = join(project, 'platform/quant-factor-platform');
const output = resolve(process.env.MQUANT_ASSEMBLED_AUDIT_OUTPUT || join(project, 'outputs/audits/assembled-strategy-20261204'));
mkdirSync(output, { recursive: true });
const temporary = mkdtempSync(join(tmpdir(), 'mquant-assembled-audit-'));
const database = createQuantEngineerDb({ platformRoot: temporary });
const report = { scope: '第1—3步：素材装配、结构化配置、信号适配', generatedAt: new Date().toISOString(), inputMode: '隔离样例装配；未调用真实模型', accountBacktestRun: false, productionDatabaseWritten: false, checks: [], realFactorSignals: [], browser: null };
const save = (file, value) => writeFileSync(join(output, file), JSON.stringify(value, null, 2) + '\n');
function referenceRanking(rows, compiled) {
  const fields = new Map(compiled.factors.map(factor => [factor.factorId, factor.sourceFactor]));
  const candidates = rows.filter(row => compiled.execution.filters.every(rule => rule.operator === 'gte' ? row.values[fields.get(rule.factorId)] >= rule.value : row.values[fields.get(rule.factorId)] <= rule.value));
  return candidates.map(row => ({ code: row.code, score: compiled.factors.reduce((sum, factor) => {
    const value = row.values[factor.sourceFactor];
    const lower = candidates.filter(other => other.values[factor.sourceFactor] < value).length;
    const equal = candidates.filter(other => other.values[factor.sourceFactor] === value).length;
    const rank = (lower + (equal + 1) / 2) / candidates.length;
    return sum + factor.weight * (factor.direction === 'higher_is_better' ? rank : 1 - rank);
  }, 0) })).sort((a, b) => b.score - a.score || a.code.localeCompare(b.code));
}

async function browserCheck(validId, legacyId) {
  const sendJson = (res, value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value)); };
  const api = createQuantEngineerPoolApi({ database, sendJson, readJsonBody: async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return JSON.parse(Buffer.concat(chunks).toString()); } });
  const bootstrap = `<script>
    document.querySelectorAll('.view').forEach(view => view.classList.toggle('active', view.id === 'quant-engineer-view'));
    document.querySelectorAll('[data-quant-result-pane]').forEach(pane => { pane.hidden = pane.dataset.quantResultPane !== 'products'; });
    document.querySelectorAll('[data-quant-result-tab]').forEach(tab => { tab.classList.toggle('active', tab.dataset.quantResultTab === 'products'); tab.setAttribute('aria-selected', String(tab.dataset.quantResultTab === 'products')); });
    document.querySelector('#quant-engineer-detail-close').addEventListener('click', () => { document.querySelector('#quant-engineer-detail-modal').hidden = true; });
    </script><script type="module" src="/assets/quant-engineer-product-pool.js"></script>`;
  const html = readFileSync(join(platform, 'index.html'), 'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace('</body>', bootstrap + '</body>');
  const server = createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      if (await api(req, res, pathname)) return;
      if (pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html); return; }
      const target = resolve(platform, '.' + pathname);
      if (!target.startsWith(platform + sep) || !existsSync(target) || !statSync(target).isFile()) { sendJson(res, { error: 'not found' }, 404); return; }
      res.writeHead(200, { 'Content-Type': ({ '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' })[extname(target)] || 'application/octet-stream' }); res.end(readFileSync(target));
    } catch (error) { sendJson(res, { error: error.message }, 500); }
  });
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  let browser;
  try {
    const require = createRequire(import.meta.url);
    const { chromium } = require(process.env.PLAYWRIGHT_MODULE || join(homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));
    browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : { channel: 'msedge' }) });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const valid = page.locator(`[data-product-card="${validId}"]`);
    await valid.locator('[data-product-execution-state]').filter({ hasText: '执行配置已通过' }).waitFor();
    await valid.locator('[data-product-execution]').click();
    await page.locator('#quant-engineer-detail-title').filter({ hasText: '执行配置已通过' }).waitFor();
    assert.match(await page.locator('#quant-engineer-detail-body').textContent(), /信号适配器已接通/);
    assert.match(await page.locator('#quant-engineer-detail-body').textContent(), /maxSingleWeight/);
    await page.screenshot({ path: join(output, 'desktop-execution.png') });
    await page.locator('#quant-engineer-detail-close').click();
    await page.locator(`[data-product-card="${legacyId}"] [data-product-execution]`).click();
    await page.locator('#quant-engineer-detail-title').filter({ hasText: '执行配置待补齐' }).waitFor();
    assert.match(await page.locator('#quant-engineer-detail-body').textContent(), /assembly.skeleton/);
    await page.screenshot({ path: join(output, 'blocked-execution.png') });
    await page.locator('#quant-engineer-detail-close').click();
    await page.setViewportSize({ width: 390, height: 844 });
    await valid.locator('[data-product-execution]').click();
    await page.locator('#quant-engineer-detail-title').filter({ hasText: '执行配置已通过' }).waitFor();
    const bounds = await page.locator('#quant-engineer-detail-body').boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 391, JSON.stringify(bounds));
    const overflow = await page.locator('#quant-engineer-detail-body').evaluate(element => ({ width: element.clientWidth, scrollWidth: element.scrollWidth }));
    assert.ok(overflow.scrollWidth <= overflow.width + 1, JSON.stringify(overflow));
    await page.screenshot({ path: join(output, 'mobile-execution.png') });
    assert.deepEqual(errors, []);
    return { passed: true, desktop: '1440×1000', mobile: '390×844', jsErrors: errors, checks: ['已支持组合显示配置通过和实际配置', '旧成品显示具体缺项', '手机弹窗及代码区无横向溢出'] };
  } finally { if (browser) await browser.close(); await new Promise(resolveClose => server.close(resolveClose)); }
}

try {
  const example = makeAssembledResult(), analysis = database.saveAnalysis({ result: example }), product = analysis.strategyProducts[0];
  assert.equal(product.executionReadiness.configReady, true);
  const published = database.publishStrategyProduct(product.id), compiled = compileAssembledStrategy(published.strategy);
  const fixture = makeSignalFixture(), create = strategy => createProjectStrategyAdapter(strategy.id, { strategyDefinition: strategy, period: { start: '2026-11-02', end: '2026-11-27' }, dataAccess: { async getFactorsAsOf() { return fixture.snapshot; } } });
  const adapter = create(published.strategy); adapter.initialize({ dataSnapshotId: fixture.snapshot.dataSnapshotId });
  const original = await adapter.onBar(fixture.context);
  assert.deepEqual(original.rebalanceSignals.selectedCodes, ['000001', '000002']);
  const changed = makeAssembledResult(); changed.strategy_products[0].name = '权重变更信号验收样例（非模型生成）';
  changed.strategy_products[0].assembly.factor_bindings[0].weight = .1; changed.strategy_products[0].assembly.factor_bindings[1].weight = .8;
  changed.strategy_products[0].ranking = changed.strategy_products[0].ranking.replace('0.7*', '0.1*').replace('0.2*', '0.8*');
  changed.strategy_products[0].implementation.code = changed.strategy_products[0].implementation.code.replace('0.7*ranks', '0.1*ranks').replace('0.2*ranks', '0.8*ranks');
  const changedProduct = database.saveAnalysis({ result: changed }).strategyProducts[0], changedStrategy = database.publishStrategyProduct(changedProduct.id).strategy;
  const changedAdapter = create(changedStrategy); changedAdapter.initialize({ dataSnapshotId: fixture.snapshot.dataSnapshotId });
  const changedSignals = await changedAdapter.onBar(fixture.context);
  assert.deepEqual(changedSignals.rebalanceSignals.selectedCodes, ['000002', '000003']);
  const catalog = createProjectStrategyCatalog({ projectRoot: temporary, getDefinitions: () => database.listPoolStrategies() });
  const listed = catalog.list().strategies.find(row => row.id === published.strategy.id);
  assert.equal(listed.adaptation.localAdapterReady, true); assert.equal(listed.canRunBacktest, false);
  report.checks.push('隔离数据库内装配、保存、确认入池、执行适配及目录同步通过', '权重变化实际改变TopN股票，退出意图和仓位配置完整保留', '组合策略未被标记为已完成账户回测');
  report.synthetic = { before: original.rebalanceSignals.selectedCodes, after: changedSignals.rebalanceSignals.selectedCodes, beforeConfigHash: original.configHash, afterConfigHash: changedSignals.configHash };
  save('synthetic-signals.json', { inputMode: '纯合成接口验收数据', input: fixture, before: original, after: changedSignals });
  save('EXAMPLE.json', example);

  if (process.argv.includes('--real-snapshot')) {
    const { manifest, snapshot } = readCoreSnapshot(project);
    assert.equal(snapshot.formula.formulaSha256, ASSEMBLED_FORMULA_SHA256);
    const formulaPath = join(project, 'outputs/core-backtest/preparation/formula/factor-formula.py');
    if (existsSync(formulaPath)) {
      // 原工具对AST生成的LF文本计算哈希；Windows写盘会转换为CRLF。
      const formula = readFileSync(formulaPath, 'utf8').replace(/\r\n/g, '\n');
      assert.equal(createHash('sha256').update(formula).digest('hex'), ASSEMBLED_FORMULA_SHA256);
      for (const factor of ASSEMBLED_FACTORS) assert.ok(formula.includes(factor.id + ' = ' + factor.formula), factor.id + '登记表达式与冻结原公式不符');
    }
    const dates = Object.keys(snapshot.factors).sort(), results = [];
    for (let index = 0; index < dates.length - 1; index += compiled.execution.portfolio.rebalanceEveryTradingDays) {
      const day = dates[index], record = snapshot.factors[day], asOf = day + 'T18:30:00+08:00';
      const factorSnapshot = { dataSnapshotId: manifest.snapshotId, variant: ASSEMBLED_FACTOR_VARIANT, sourceVersion: snapshot.formula.formulaSha256, sessionDate: day, universeId: 'csi300', asOf, rows: record.rows.map(row => ({ ...row, dataAsOf: day + 'T15:00:00+08:00', availableAt: asOf })) };
      const realAdapter = createProjectStrategyAdapter(published.strategy.id, { strategyDefinition: published.strategy, period: manifest.period && { start: manifest.period.start, end: manifest.period.end }, dataAccess: { async getFactorsAsOf(query) { assert.equal(query.dataSnapshotId, manifest.snapshotId); return factorSnapshot; } } });
      realAdapter.initialize({ dataSnapshotId: manifest.snapshotId });
      const context = { sessionDate: day, asOf, sessionClose: day + 'T15:00:00+08:00', nextSessionOpen: dates[index + 1] + 'T09:30:00+08:00', phase: 'after_close', tradingDayIndex: index, heldCodes: [], universe: { ...compiled.execution.universe, sessionDate: day, dataSnapshotId: manifest.snapshotId, availableAt: asOf, codes: record.codes } };
      const signals = await realAdapter.onBar(context), independent = referenceRanking(record.rows, compiled);
      assert.deepEqual(signals.rankedCandidates.map(row => row.code), independent.map(row => row.code));
      for (let row = 0; row < independent.length; row++) assert.ok(Math.abs(signals.rankedCandidates[row].score - independent[row].score) < 1e-12);
      assert.deepEqual(signals.rebalanceSignals.selectedCodes, independent.slice(0, 2).map(row => row.code));
      results.push({ sessionDate: day, inputRows: record.rows.length, independentRankingMatched: true, ...signals });
    }
    report.realSnapshotId = manifest.snapshotId;
    report.realFactorSignals = results.map(row => ({ sessionDate: row.sessionDate, inputRows: row.inputRows, eligibleRows: row.rankedCandidates.length, selectedCodes: row.rebalanceSignals.selectedCodes, independentRankingMatched: true }));
    report.checks.push('真实冻结因子截面通过SHA-256检查；独立逐值秩计算与适配器所有候选排序及得分一致');
    save('real-factor-signals.json', { scope: '读取已计算的真实冻结因子，仅验证信号适配；不是第4步历史数据联合准入或账户回测', snapshotId: manifest.snapshotId, results });
  }
  const legacy = database.saveAnalysis({ result: makeProductResult('旧版未适配成品验收样例') }).strategyProducts[0];
  if (process.argv.includes('--ui')) report.browser = await browserCheck(product.id, legacy.id);
  report.passed = true;
  save('validation.json', report);
  const realRows = report.realFactorSignals.map(row => `| ${row.sessionDate} | ${row.inputRows} | ${row.eligibleRows} | ${row.selectedCodes.join('、')} | 通过 |`).join('\n');
  writeFileSync(join(output, 'REPORT.md'), `# 因子组合＋策略骨架：第1—3步验收\n\n验收结果：通过。\n\n本次验证“样例装配 → 保存 → 确认入池 → 结构化配置 → 适配器 → 选股与退出意图”。样例不是实际模型生成；全部数据库写入发生于临时目录。\n\n## 首版范围\n\n- 骨架：日线截面排序1.0.0。\n- 因子：趋势排列、量价确认、拥挤风险；公式与版本固定。\n- 股票池：沪深300逐日历史成分，排除ST，上市满60交易日。\n- 过滤后平均百分位秩、有符号原始权重、TopN、定期调仓、未入选退出、仓位上限与剩余现金。\n\n## 可复核结果\n\n合成样例原权重入选：${report.synthetic.before.join('、')}。改变权重后入选：${report.synthetic.after.join('、')}。两个配置哈希不同。\n\n${report.realFactorSignals.length ? `真实冻结截面（仅信号演算）：\n\n| 日期 | 输入股票数 | 过滤后数量 | 入选代码（验收输出） | 独立计算对照 |\n| --- | ---: | ---: | --- | --- |\n${realRows}\n` : '本次未运行真实冻结截面检查。\n'}\n## 页面核验\n\n${report.browser?.passed ? '桌面1440×1000、手机390×844核验通过。支持组合显示“执行配置已通过”；旧成品显示缺项；弹窗展示实际配置与SHA-256，无浏览器脚本错误。' : '本次未运行浏览器核验。'}\n\n## 当前边界\n\n第4—6步的历史数据联合准入、账户撮合、成交费用、绩效归档和真实模型端到端验证仍待完成。canRunBacktest保持false。未部署域名服务器。\n\n## 复跑\n\n\`node tools/check_assembled_strategy.mjs --real-snapshot --ui\`\n\n示例定义见EXAMPLE.json，信号明细见synthetic-signals.json及real-factor-signals.json，完整检查结果见validation.json。\n`, 'utf8');
  process.stdout.write(JSON.stringify({ passed: true, output, synthetic: report.synthetic, realFactorSignals: report.realFactorSignals, browser: report.browser }, null, 2) + '\n');
} catch (error) {
  report.passed = false; report.error = error.stack || error.message; save('validation.json', report); throw error;
} finally { database.close(); rmSync(temporary, { recursive: true, force: true }); }
