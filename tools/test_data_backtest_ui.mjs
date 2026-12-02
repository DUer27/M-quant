import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

// 使用本机已有Playwright；可通过PLAYWRIGHT_MODULE指定其模块URL。
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const repo = fileURLToPath(new URL('../', import.meta.url));
const probe = createServer();
await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
const port = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const server = spawn(process.execPath, ['platform/quant-factor-platform/server.mjs'], {
  cwd: repo, env: { ...process.env, HOST: '127.0.0.1', PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
});
let stderr = '';
server.stderr.on('data', (data) => { stderr += data; });
const url = `http://127.0.0.1:${port}`;
const screenshotDir = process.env.UI_SCREENSHOT_DIR;
let browser;
const checks = [];
try {
  let ready = false;
  for (let i = 0; i < 60; i += 1) {
    if (server.exitCode !== null) throw new Error(`测试服务提前结束：${stderr}`);
    try { const response = await fetch(`${url}/strategy-backtest-api/spec`); if (response.ok) { ready = true; break; } } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(ready, `测试服务未启动：${stderr}`);
  browser = await chromium.launch({
    headless: true,
    ...(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : { channel: 'msedge' }),
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 }, acceptDownloads: true });
  const errors = [];
  const apiRequests = [];
  page.on("request", (request) => { if (request.url().includes("/strategy-backtest-api/")) apiRequests.push(new URL(request.url()).pathname); });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${url}/#data-backtest`, { waitUntil: 'domcontentloaded' });
  await page.locator('#data-backtest-view.active').waitFor();
  const menu = page.locator('[data-view-target="data-backtest"]');
  assert.equal(await menu.evaluate((element) => element.previousElementSibling.textContent.trim()), '建仓压力测试');
  await menu.click();
  await page.locator('#db-fields:not([disabled])').waitFor();
  assert.ok(await page.locator('#data-backtest-view').evaluate((element) => element.classList.contains('active')));
  assert.ok(await menu.evaluate((element) => element.classList.contains('active')));
  assert.equal(await page.locator('[data-db-metric]').count(), 17);
  // The independent short-run panel reuses the card class; the strategy-pool
  // template must still contain its own four, initially unavailable metrics.
  assert.equal(await page.locator('#db-primary-metrics .db-primary-card').count(), 4);
  assert.equal(await page.locator('#short-backtest-panel .db-primary-card').count(), 4);
  assert.equal(await page.locator('#db-formulas dt').count(), 21);
  assert.ok(await page.getByRole('button', { name: '运行回测 · 待开放' }).isDisabled());
  checks.push('菜单位置、页面切换、策略池模板21指标及独立短区间模块边界');

  await page.locator('#db-validate').click();
  await page.locator('#db-message[data-tone="success"]').waitFor();
  const downloadTask = page.waitForEvent('download');
  await page.locator('#db-export').click();
  const download = await downloadTask;
  const exported = JSON.parse(await readFile(await download.path(), 'utf8'));
  assert.equal(exported.kind, 'backtest_configuration');
  assert.equal(exported.config.costs.minimumCommission, 5);
  assert.match(exported.configHash, /^[a-f0-9]{64}$/);
  checks.push('真实后端校验及JSON参数导出');

  await page.locator('#db-capital').fill('2000000');
  assert.ok(await page.locator('#db-export').isDisabled());
  await page.locator('#db-end-policy').selectOption('explicit');
  assert.ok(await page.locator('#db-end').isVisible());
  await page.locator('#db-end').fill('2026-09-11');
  await page.locator('#db-validate').click();
  await page.locator('#db-message[data-tone="success"]').waitFor();
  checks.push('修改后旧校验失效、显式日期校验');

  await page.locator('.db-advanced > summary').click();
  await page.locator('#db-selection').fill('5');
  await page.locator('#db-holdings').fill('5');
  await page.locator('#db-validate').click();
  await page.locator('#db-message[data-tone="error"]').waitFor();
  assert.match(await page.locator('#db-message').textContent(), /无法满足/);
  assert.ok(await page.locator('#db-export').isDisabled());
  await page.locator('#db-reset').click();
  assert.equal(await page.locator('#db-capital').inputValue(), '1000000');
  assert.equal(await page.locator('#db-selection').inputValue(), '30');
  assert.ok(await page.locator('#db-end-row').isHidden());
  checks.push('仓位不可能时后端拒绝、恢复默认');

  await page.locator('[data-db-chart="drawdown"]').click();
  assert.equal(await page.locator('#db-chart-title').textContent(), '回撤表现');
  await page.locator('[data-db-detail="trades"]').click();
  assert.match(await page.locator('#db-detail-empty').textContent(), /逐项税费/);
  await page.locator('[data-db-chart="return"]').click();
  await page.locator('[data-db-detail="year"]').click();
  await page.locator('.db-advanced').evaluate((element) => { element.open = false; });
  checks.push('收益/回撤、年度/月度/交易明细切换');

  await page.evaluate(() => document.activeElement?.blur());
  await page.evaluate(() => window.scrollTo(0, 0));
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
    await page.screenshot({ path: join(screenshotDir, 'data-backtest-desktop.png'), fullPage: true });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'data-backtest-mobile.png'), fullPage: true });
  checks.push('390像素手机布局无横向溢出');

  const failedPage = await browser.newPage();
  await failedPage.route('**/strategy-backtest-api/spec', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"测试服务暂不可用"}' }));
  await failedPage.goto(url, { waitUntil: 'domcontentloaded' });
  await failedPage.locator('[data-view-target="data-backtest"]').click();
  await failedPage.locator('#db-retry:not([hidden])').waitFor();
  assert.ok(await failedPage.locator('#db-capital').isDisabled());
  await failedPage.unroute('**/strategy-backtest-api/spec');
  await failedPage.locator('#db-retry').click();
  await failedPage.locator('#db-fields:not([disabled])').waitFor();
  checks.push('配置加载失败提示与重试恢复');
  await failedPage.close();

  assert.equal(await page.locator("#db-local-result, #db-load-local, #db-import-file, #db-recalculate").count(), 0);
  assert.equal(await page.locator("#data-backtest-view input[type=file]").count(), 0);
  const metricTexts = await page.locator("#db-primary-metrics .db-primary-card strong, #db-secondary-metrics [data-db-metric] strong").allTextContents();
  assert.equal(metricTexts.length, 21);
  assert.ok(metricTexts.every((text) => text === "--"));
  for (const id of ["export-svg", "export-png", "export-metrics", "export-report"]) assert.ok(await page.locator("#db-" + id).isDisabled());
  assert.equal(await page.locator("#db-chart").isHidden(), true);
  assert.equal(await page.locator("#db-run-status").textContent(), "尚未运行");
  checks.push("旧结果与净值导入入口已移除，校验和切换区间不会生成绩效");
  await page.locator("#db-open-log").click();
  assert.ok(await page.getByRole("dialog", { name: "交易日志" }).isVisible());
  assert.match(await page.locator(".db-log-empty").textContent(), /尚未运行回测/);
  await page.locator("#db-close-log").click();
  assert.ok(await page.locator("#db-log-dialog").isHidden());
  await page.locator("#db-open-log").click();
  await page.keyboard.press("Escape");
  assert.ok(await page.locator("#db-log-dialog").isHidden());
  checks.push("交易日志独立弹窗可打开、关闭和按Escape退出，日志为空");
  assert.ok(apiRequests.every((path) => !path.endsWith("/local-results") && !path.endsWith("/calculate")));
  checks.push("页面没有请求旧报告列表或净值复算接口");
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ checks, passed: checks.length, pageErrors: errors }, null, 2));
} finally {
  if (browser) await browser.close();
  const stopped = new Promise((resolve) => server.once('exit', resolve));
  if (server.exitCode === null) { server.kill(); await stopped; }
}
