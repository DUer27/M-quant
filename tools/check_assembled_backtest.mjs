import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createQuantEngineerDb } from '../platform/quant-factor-platform/quant-engineer-db.mjs';
import { createQuantEngineerPoolApi } from '../platform/quant-factor-platform/quant-engineer-pool-api.mjs';
import { createStrategyBacktestService } from '../platform/quant-factor-platform/backtest/service.mjs';
import { readCoreSnapshot } from '../platform/quant-factor-platform/backtest/core-data.mjs';
import { auditAssembledReport } from '../platform/quant-factor-platform/backtest/assembled-audit.mjs';
import { makeAssembledResult } from '../platform/quant-factor-platform/tests/fixtures/assembled-strategy-fixture.mjs';

const { values } = parseArgs({ options: { 'model-result': { type: 'string' }, ui: { type: 'boolean', default: false } } });
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..'), platform = join(project, 'platform/quant-factor-platform');
const output = resolve(process.env.MQUANT_BACKTEST_AUDIT_OUTPUT || join(project, 'outputs/audits/assembled-backtest-20261204'));
mkdirSync(output, { recursive: true });
const source = readCoreSnapshot(project), temporary = mkdtempSync(join(tmpdir(), 'mquant-assembled-e2e-'));
const folder = join(temporary, 'outputs/core-backtest/snapshots', source.manifest.snapshotId); mkdirSync(folder, { recursive: true });
copyFileSync(join(project, 'outputs/core-backtest/snapshots', source.manifest.snapshotId, 'data.json'), join(folder, 'data.json'));
copyFileSync(join(project, 'outputs/core-backtest/latest-snapshot.json'), join(temporary, 'outputs/core-backtest/latest-snapshot.json'));
const database = createQuantEngineerDb({ platformRoot: temporary }), modelResult = values['model-result'] ? resolve(values['model-result']) : null;
const result = modelResult ? JSON.parse(readFileSync(modelResult, 'utf8')) : makeAssembledResult();
const analysis = database.saveAnalysis({ result }), product = analysis.strategyProducts.find(row => row.executionReadiness.configReady);
if (!product) { database.close(); rmSync(temporary, { recursive: true, force: true }); throw Error('输入没有通过执行配置校验的成品：' + JSON.stringify(analysis.productIssues)); }
const evidence = { startedAt: new Date().toISOString(), scope: '第4—6步：历史预检、共用账户回测、归档、导出和复跑验收', inputMode: modelResult ? '实际生成服务返回的组合成品' : '隔离装配样例，非模型生成', liveModelEvidence: modelResult && existsSync(join(dirname(modelResult), 'generation-status.json')) ? JSON.parse(readFileSync(join(dirname(modelResult), 'generation-status.json'), 'utf8')) : null, productionDatabaseWritten: false, deployed: false, productId: product.id, checks: [], browser: null };
const save = (name, value) => writeFileSync(join(output, name), JSON.stringify(value, null, 2) + '\n');
const sendJson = (res, data, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
const readJsonBody = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return JSON.parse(Buffer.concat(chunks).toString()); };
const poolApi = createQuantEngineerPoolApi({ database, sendJson, readJsonBody });
const backtestApi = createStrategyBacktestService({ projectRoot: temporary, getDefinitions: () => database.listPoolStrategies(), sendJson, readJsonBody });
const bootstrap = `<script>document.querySelectorAll('[data-view-target]').forEach(button=>button.addEventListener('click',()=>{document.querySelectorAll('.view').forEach(view=>view.classList.toggle('active',view.id===button.dataset.viewTarget+'-view'));window.dispatchEvent(new CustomEvent('platform:viewchange',{detail:{view:button.dataset.viewTarget}}));}));</script><script type="module" src="/assets/quant-engineer.js"></script><script type="module" src="/assets/data-backtest.js"></script><script type="module" src="/assets/backtest-database.js"></script>`;
const html = readFileSync(join(platform, 'index.html'), 'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace('</body>', bootstrap + '</body>');
const server = createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (await poolApi(req, res, pathname) || await backtestApi(req, res, pathname)) return;
    if (pathname === '/quant-engineer-api/status') { sendJson(res, { configured: false, reason: 'isolated_backtest_harness' }); return; }
    if (pathname === '/quant-engineer-api/overview') { sendJson(res, database.overview()); return; }
    if (pathname.startsWith('/quant-engineer-api/analyses/')) { sendJson(res, database.getAnalysis(pathname.split('/').at(-1))); return; }
    const collection = pathname.match(/^\/quant-engineer-api\/(documents|factors|strategies|analyses)$/);
    if (collection && req.method === 'GET') { sendJson(res, database.list(collection[1])); return; }
    if (pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html); return; }
    const target = resolve(platform, '.' + pathname);
    if (!target.startsWith(platform + sep) || !existsSync(target) || !statSync(target).isFile()) { sendJson(res, { error: '隔离验收接口不存在' }, 404); return; }
    res.writeHead(200, { 'Content-Type': ({ '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' })[extname(target)] || 'application/octet-stream' }); res.end(readFileSync(target));
  } catch (error) { sendJson(res, { error: error.message }, error.status || 500); }
});
await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
const base = `http://127.0.0.1:${server.address().port}`;
const request = async (path, body) => { const response = await fetch(base + path, { ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) }); const data = await response.json(); assert.ok(response.ok, JSON.stringify(data)); return data; };
const run = async config => {
  const job = await request('/strategy-backtest-api/runs', config), until = Date.now() + 60000; let current;
  do { await new Promise(resolveWait => setTimeout(resolveWait, 100)); current = await request('/strategy-backtest-api/runs/' + job.runId); } while (['queued', 'running'].includes(current.status) && Date.now() < until);
  assert.equal(current.status, 'succeeded', current.error); return request('/strategy-backtest-api/runs/' + job.runId + '/result');
};
let browser;
try {
  let page, strategyId;
  if (values.ui) {
    const require = createRequire(import.meta.url), { chromium } = require(process.env.PLAYWRIGHT_MODULE || join(homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));
    browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : { channel: 'msedge' }) });
    page = await browser.newPage({ viewport: { width: 1440, height: 1100 }, acceptDownloads: true });
    const errors = []; page.on('pageerror', error => errors.push(error.message)); evidence.browser = { errors, passed: false };
    await page.goto(base);
    await page.locator('[data-view-target="data-backtest"]').click(); await page.locator('#db-strategy option').first().waitFor({ state: 'attached' });
    await page.locator('#db-capital').fill('234567');
    await page.locator('[data-view-target="quant-engineer"]').click(); await page.locator('[data-quant-result-tab="products"]').click();
    await page.locator(`[data-product-card="${product.id}"] [data-product-publish]`).click();
    const poolButton = page.locator(`[data-product-card="${product.id}"] [data-product-open-pool]`); await poolButton.waitFor();
    strategyId = database.getStrategyProduct(product.id).poolEntry.id;
    await poolButton.click(); await page.waitForFunction(id => document.querySelector('#db-strategy').value === id, strategyId);
    await page.waitForFunction(() => document.querySelector('#db-run').disabled === false);
    assert.equal(await page.locator('#db-capital').inputValue(), '234567');
    for (const id of ['selection', 'holdings', 'rebalance', 'universe', 'max-weight']) assert.equal(await page.locator('#db-' + id).isDisabled(), true);
    evidence.checks.push('真实页面确认入池并跳转回测，成品规则锁定，保留用户资金设置');
    await page.locator('#db-check-data').click(); await page.locator('#db-preflight').filter({ hasText: '本策略区间检查通过' }).waitFor();
    await page.screenshot({ path: join(output, 'desktop-preflight.png') });
  } else {
    const published = await request('/quant-engineer-api/strategy-products/' + product.id + '/publish', { confirmed: true }); strategyId = published.strategy.id;
  }
  const catalog = await request('/strategy-backtest-api/strategies'), entry = catalog.strategies.find(row => row.id === strategyId);
  assert.equal(entry.canRunBacktest, true); assert.equal(entry.lockedStrategyRules, true);
  const config = structuredClone(entry.defaultConfig); config.account.initialCash = 234567;
  const preflight = await request('/strategy-backtest-api/preflight', { strategyId, start: config.period.start, end: config.period.end });
  assert.equal(preflight.canRunBacktest, true); assert.equal(preflight.metrics, null); assert.equal(preflight.dataAudit.warmup.observations, 126); save('preflight.json', preflight);
  evidence.checks.push('真实冻结输入、原公式、逐日历史成分、126条预热、状态和公司行动通过预检');
  let first;
  if (page) {
    await page.locator('#db-run').click(); await page.locator('#db-run-status').filter({ hasText: '已完成' }).waitFor({ timeout: 60000 });
    const jobs = await request('/strategy-backtest-api/runs'), job = jobs.runs.find(row => row.strategyId === strategyId && row.status === 'succeeded'); assert.ok(job);
    first = await request('/strategy-backtest-api/runs/' + job.runId + '/result');
    await page.locator('[data-db-detail="trades"]').click(); await page.locator('#db-detail-table tbody tr').first().waitFor();
    await page.screenshot({ path: join(output, 'desktop-result.png') });
    const downloadEvent = page.waitForEvent('download'); await page.locator('#db-export-report').click(); const download = await downloadEvent;
    await download.saveAs(join(output, 'downloaded-report.json')); assert.deepEqual(JSON.parse(readFileSync(join(output, 'downloaded-report.json'), 'utf8')), first);
    evidence.checks.push('真实页面点击运行、查看成交及净值，导出JSON与后台报告逐字段一致');
  } else first = await run(config);
  assert.ok(first.fills.length > 0); const independent = auditAssembledReport(first, source.snapshot);
  save('run-report.json', first); save('independent-audit.json', independent);
  evidence.checks.push('共用账户实际产生成交、费用和净值；独立算法重新核对排序、现金、持仓、T+1及费用');
  const repeated = await run(config), comparableFills = report => report.fills.map(({ id, orderId, ...fill }) => fill);
  assert.deepEqual(first.signals, repeated.signals); assert.deepEqual(first.daily, repeated.daily); assert.deepEqual(first.metrics, repeated.metrics); assert.deepEqual(comparableFills(first), comparableFills(repeated));
  assert.equal(auditAssembledReport(repeated, source.snapshot).passed, true); save('rerun-report.json', repeated);
  const overview = await request('/strategy-backtest-api/database'); assert.equal(overview.runs, 2);
  const archived = await request('/strategy-backtest-api/database/runs/' + encodeURIComponent('core:' + first.runId) + '/report'); assert.deepEqual(archived, first);
  evidence.checks.push('两次实际worker执行的信号、成交、每日净值与指标一致，两份报告自动归档并可查询');
  if (page) {
    await page.reload(); await page.locator('[data-view-target="data-backtest"]').click(); await page.locator('#db-strategy option').filter({ hasText: entry.name }).waitFor({ state: 'attached' });
    await page.locator('#db-strategy').selectOption(strategyId); await page.locator('#db-history option[value="' + first.runId + '"]').waitFor({ state: 'attached' });
    await page.locator('#db-history').selectOption(first.runId); await page.locator('#db-run-status').filter({ hasText: '已完成' }).waitFor();
    assert.equal(await page.locator('#db-capital').inputValue(), '234567');
    await page.setViewportSize({ width: 390, height: 844 }); await page.locator('#db-run-status').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(output, 'mobile-result.png') });
    const bounds = await page.locator('#db-run').boundingBox(); assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 391, JSON.stringify(bounds));
    assert.deepEqual(evidence.browser.errors, []); evidence.browser.passed = true; evidence.checks.push('刷新后可恢复归档结果与原始资金，桌面/手机无脚本错误');
  }
  const bytes = readFileSync(join(project, 'outputs/core-backtest/snapshots', source.manifest.snapshotId, 'data.json')); assert.equal(createHash('sha256').update(bytes).digest('hex'), source.manifest.snapshotId);
  evidence.passed = true; evidence.finishedAt = new Date().toISOString(); evidence.strategyId = strategyId; evidence.snapshotId = source.manifest.snapshotId; evidence.runIds = [first.runId, repeated.runId]; evidence.configHash = first.configHash;
  evidence.observations = first.observations; evidence.signals = first.signals.length; evidence.fills = first.fills.length; evidence.accountChecks = first.checks; evidence.independent = independent;
  save('validation.json', evidence);
  writeFileSync(join(output, 'REPORT.md'), `# 因子组合策略：后三步闭环验收\n\n验收结果：通过。\n\n输入：${evidence.inputMode}。全部成品确认、任务和数据库写入都在临时目录完成。\n\n## 验证结果\n\n${evidence.checks.map(check => '- ' + check).join('\n')}\n\n区间：${first.actualRange.start}—${first.actualRange.end}，${first.observations}个交易日；${first.signals.length}次信号，${first.fills.length}笔成交。\n\n策略ID：${strategyId}\n\n数据快照：${source.manifest.snapshotId}\n\n配置哈希：${first.configHash}\n\n## 可复核产物\n\n- preflight.json：真实历史预检。\n- run-report.json、rerun-report.json：两次实际worker报告。\n- independent-audit.json：独立排序和账本复算。\n- downloaded-report.json：真实页面导出的报告。\n- desktop-preflight.png、desktop-result.png、mobile-result.png：页面检查。\n- live-generation/：实际模型生成记录（使用--model-result时）。\n\n## 适用边界\n\n只放行当前成品及完整冻结数据覆盖的短区间。历史重建来源和成交代理模型见报告provenance。未向用户正式策略池或结果库写入验收样例，未部署域名服务器，未重启本机后台。\n`, 'utf8');
  process.stdout.write(JSON.stringify({ passed: true, output, observations: evidence.observations, signals: evidence.signals, fills: evidence.fills, browser: evidence.browser, inputMode: evidence.inputMode }, null, 2) + '\n');
} catch (error) { evidence.passed = false; evidence.error = error.stack || error.message; save('validation.json', evidence); throw error; }
finally { if (browser) await browser.close(); await new Promise(resolveClose => server.close(resolveClose)); database.close(); rmSync(temporary, { recursive: true, force: true }); }
