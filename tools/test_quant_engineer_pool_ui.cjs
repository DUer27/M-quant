const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http'), assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));

(async () => {
  const project = path.resolve(__dirname, '..'), platform = path.join(project, 'platform/quant-factor-platform');
  const load = file => import(pathToFileURL(path.join(platform, file)));
  const { createQuantEngineerDb } = await load('quant-engineer-db.mjs');
  const { createQuantEngineerPoolApi } = await load('quant-engineer-pool-api.mjs');
  const { createProjectStrategyCatalog } = await load('backtest/strategy-catalog.mjs');
  const { createResultsDatabase } = await load('backtest/results-database.mjs');
  const { createResultsApi } = await load('backtest/results-api.mjs');
  const { createCoreBacktestService } = await load('backtest/core-service.mjs');
  const { createShortBacktestService } = await load('backtest/short-service.mjs');
  const { DEFAULT_BACKTEST_CONFIG, METRIC_DEFINITIONS } = await load('backtest/spec.mjs');
  const { makeProductResult } = await load('tests/fixtures/quant-engineer-product-fixture.mjs');
  const { createGeneratorFixture } = await load('tests/fixtures/quant-engineer-generator-fixture.mjs');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'mquant-product-ui-'));
  const database = createQuantEngineerDb({ platformRoot: temporary }), results = createResultsDatabase({ projectRoot: temporary });
  const catalog = createProjectStrategyCatalog({ projectRoot: temporary, getDefinitions: () => [{ id: 'core_volume_price_trend_v1', name: '原有核心策略' }, ...database.listPoolStrategies()] });
  const core = createCoreBacktestService({ projectRoot: temporary }), short = createShortBacktestService({ projectRoot: temporary });
  const sendJson = (res, data, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
  const readJsonBody = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return JSON.parse(Buffer.concat(chunks).toString()); };
  const publishApi = createQuantEngineerPoolApi({ database, sendJson, readJsonBody });
  const resultsApi = createResultsApi({ database: results, sendJson, readJsonBody, getStrategies: () => catalog.list().strategies });
  let failNextPublish = false;
  let engineConfigured = false;
  const generator = createGeneratorFixture({ database });
  const checks = [], errors = [];
  const incomplete = structuredClone(makeProductResult('缺少绑定的组合').strategy_products[0]);
  delete incomplete.assembly.skeleton;
  delete incomplete.assembly.factor_bindings;
  const legacyProducts = [
    { id: 'legacy_draft', name: '旧版本直接发布的骨架', status: 'published', poolEntry: { id: 'old_pool_entry' }, definition: { kind: 'engineer_strategy', implementation: { language: 'python', code: 'def solve_exposure_skeleton():\n    raise ValueError("specification required")\n' } } },
    { id: 'incomplete_assembly', name: '缺少绑定的组合', definition: incomplete },
    { id: 'unparsed_placeholder', name: '待解析资料后生成策略', definition: null },
  ];
  // 只挂载本次验收的真实前端模块；写入仅发生在临时数据库。
  const html = fs.readFileSync(path.join(platform, 'index.html'), 'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace('</body>', `<script>
    document.querySelectorAll('[data-view-target]').forEach(button => button.addEventListener('click', () => {
      document.querySelectorAll('.view').forEach(view => view.classList.toggle('active', view.id === button.dataset.viewTarget + '-view'));
      document.querySelectorAll('[data-view-target]').forEach(item => item.classList.toggle('active', item === button));
      window.dispatchEvent(new CustomEvent('platform:viewchange', { detail: { view: button.dataset.viewTarget } }));
    }));
    </script><script type="module" src="/assets/quant-engineer.js"></script><script type="module" src="/assets/data-backtest.js"></script><script type="module" src="/assets/backtest-database.js"></script></body>`);
  const server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      if (req.method === 'GET' && pathname === '/quant-engineer-api/strategy-products') return sendJson(res, [...database.listStrategyProducts(), ...legacyProducts]);
      if (req.method === 'GET' && pathname.startsWith('/quant-engineer-api/strategy-products/')) {
        const legacy = legacyProducts.find(product => product.id === pathname.split('/').pop());
        if (legacy) return sendJson(res, legacy);
      }
      if (failNextPublish && req.method === 'POST' && pathname.endsWith('/publish')) { failNextPublish = false; return sendJson(res, { error: '临时测试故障' }, 503); }
      if (await publishApi(req, res, pathname) || await resultsApi(req, res, pathname)) return;
      if (pathname === '/quant-engineer-api/status') return sendJson(res, { configured: engineConfigured, reason: engineConfigured ? null : 'missing_api_key', model: 'fixture-model' });
      if (pathname === '/quant-engineer-api/analyze/start' && req.method === 'POST') return sendJson(res, generator.startJob(await readJsonBody(req)), 202);
      if (pathname.startsWith('/quant-engineer-api/analyze/jobs/') && req.method === 'GET') return sendJson(res, generator.getJob(pathname.split('/').pop()));
      if (pathname === '/quant-engineer-api/analyze' && req.method === 'POST') {
        try { return sendJson(res, await generator.analyze(await readJsonBody(req))); }
        catch (error) { return sendJson(res, { error: error.message, code: error.code || 'ENGINE_GENERATION_FAILED' }, error.status || 502); }
      }
      if (pathname === '/quant-engineer-api/overview') return sendJson(res, database.overview());
      if (pathname === '/quant-engineer-api/documents' && req.method === 'GET') return sendJson(res, database.list('documents'));
      if (pathname === '/quant-engineer-api/documents' && req.method === 'POST') return sendJson(res, database.saveDocument(await readJsonBody(req)), 201);
      if (pathname === '/quant-engineer-api/analyses' && req.method === 'POST') return sendJson(res, database.saveAnalysis(await readJsonBody(req)), 201);
      if (pathname.startsWith('/quant-engineer-api/analyses/')) return sendJson(res, database.getAnalysis(pathname.split('/').pop()));
      if (pathname.startsWith('/quant-engineer-api/strategies/')) return sendJson(res, database.getStrategy(pathname.split('/').pop()));
      if (pathname.startsWith('/quant-engineer-api/factors/')) return sendJson(res, database.getFactor(pathname.split('/').pop()));
      if (pathname === '/strategy-backtest-api/strategies') return sendJson(res, catalog.list());
      if (pathname === '/strategy-backtest-api/spec') return sendJson(res, { defaultConfig: DEFAULT_BACKTEST_CONFIG, metrics: METRIC_DEFINITIONS, canRunBacktest: false });
      if (pathname === '/strategy-backtest-api/execution-status') return sendJson(res, core.spec());
      if (pathname === '/strategy-backtest-api/runs') return sendJson(res, { runs: core.list() });
      if (pathname === '/strategy-backtest-api/short/spec') return sendJson(res, short.spec());
      if (pathname === '/strategy-backtest-api/short/runs') return sendJson(res, { runs: short.list() });
      if (pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(html); }
      const target = path.resolve(platform, '.' + pathname);
      if (!target.startsWith(platform + path.sep) || !fs.existsSync(target) || !fs.statSync(target).isFile()) return sendJson(res, { error: '测试接口不存在' }, 404);
      const types = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };
      res.writeHead(200, { 'Content-Type': types[path.extname(target)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); res.end(fs.readFileSync(target));
    } catch (error) { sendJson(res, { error: error.message }, error.status || 500); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let browser;
  const output = process.env.MQUANT_UI_OUTPUT || path.join(project, 'outputs/audits/engineer-pool-20261203');
  try {
    browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : { channel: 'msedge' }) });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } }), page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    const nav = async (page, name) => { await page.locator(`[data-view-target="${name}"]`).click(); await page.locator(`#${name}-view.active`).waitFor(); };
    const seed = name => database.saveAnalysis({ result: makeProductResult(name) });
    const refresh = async () => page.locator('[data-product-refresh]').click();
    await page.goto(base, { waitUntil: 'networkidle' });
    await nav(page, 'data-backtest'); await page.locator('#db-fields:not([disabled])').waitFor();
    await page.locator('#db-capital').fill('234567'); await page.locator('#db-start').fill('2016-01-01');
    await nav(page, 'quant-engineer');
    await page.locator('#quant-engineer-fill-example').click(); await page.locator('#quant-engineer-analyze').click();
    await page.locator('#quant-engineer-input-status').filter({ hasText: '尚未配置生成 API 密钥' }).waitFor();
    assert.equal(database.overview().counts.analyses, 0);
    assert.equal(generator.requests.length, 0);
    assert.equal(await page.locator('#quant-engineer-mode-title').innerText(), '尚未接通策略生成');
    assert.equal(await page.locator('#quant-engineer-result-strategy [data-product-publish], #quant-engineer-strategy-library-grid [data-product-publish], [data-quant-create-strategy]').count(), 0);
    assert.equal(await page.locator('#quant-engineer-add-to-pool').isDisabled(), true);
    assert.equal(await page.locator('.quant-engineer-results-panel #quant-engineer-add-to-pool').count(), 1);
    assert.equal(await page.locator('[data-product-card="legacy_draft"]').count(), 0);
    assert.equal(database.listStrategyProducts().length, 0); assert.equal(database.listPoolStrategies().length, 0);
    await page.locator('[data-quant-result-tab="products"]').click();
    await page.locator('[data-incomplete-product="legacy_draft"]').waitFor();
    assert.equal(await page.locator('[data-incomplete-product]').count(), 3);
    assert.equal(await page.locator('#quant-engineer-product-badge').innerText(), '0');
    const legacyCard = page.locator('[data-incomplete-product="legacy_draft"]');
    assert.match(await legacyCard.innerText(), /缺少组合定义/);
    assert.match(await legacyCard.innerText(), /曾由旧版加入策略池/);
    assert.equal(await legacyCard.locator('[data-product-publish], [data-product-open-pool]').count(), 0);
    assert.equal(await legacyCard.getByRole('button', { name: '待补齐，暂不可入池' }).isDisabled(), true);
    assert.match(await page.locator('[data-incomplete-product="incomplete_assembly"]').innerText(), /缺少来源骨架编号/);
    assert.match(await page.locator('[data-incomplete-product="incomplete_assembly"]').innerText(), /缺少至少两个不同因子/);
    assert.match(await page.locator('[data-incomplete-product="unparsed_placeholder"]').innerText(), /缺少策略定义/);
    await legacyCard.locator('[data-product-code]').click();
    await page.locator('#quant-engineer-detail-modal:not([hidden])').waitFor();
    assert.match(await page.locator('#quant-engineer-detail-body').innerText(), /缺少组合定义/);
    assert.match(await page.locator('.quant-engineer-code code').innerText(), /solve_exposure_skeleton/);
    assert.equal(await page.locator('#quant-engineer-detail-body [data-product-publish]').count(), 0);
    await page.locator('#quant-engineer-detail-close').click();
    fs.mkdirSync(output, { recursive: true });
    await legacyCard.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, 'desktop-incomplete-records.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await legacyCard.scrollIntoViewIfNeeded();
    const incompleteBounds = await legacyCard.boundingBox();
    assert.ok(incompleteBounds.x >= 0 && incompleteBounds.x + incompleteBounds.width <= 391, JSON.stringify(incompleteBounds));
    await page.screenshot({ path: path.join(output, 'mobile-incomplete-records.png') });
    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.locator('[data-product-refresh]').click();
    assert.equal(await page.locator('[data-incomplete-product]').count(), 3);
    checks.push('线上同形旧骨架、缺骨架与绑定的组合、空定义分别显示缺项；旧入池状态不冒充完整，桌面和手机可查看原代码且不再整页读取失败');
    checks.push('未配置生成API时明确阻断，不生成固定样例、不保存分析或策略');

    engineConfigured = true; generator.controls.providerStatus = 503;
    await page.locator('#quant-engineer-analyze').click();
    await page.locator('#quant-engineer-input-status').filter({ hasText: 'fixture_provider_failure' }).waitFor();
    assert.equal(database.overview().counts.analyses, 0);
    assert.equal(await page.locator('#quant-engineer-run-status').innerText(), '生成失败');
    checks.push('模型请求失败显示真实错误，不回退演示，不误报分析完成或写入样例');

    generator.controls.providerStatus = 200;
    generator.controls.reply = makeProductResult('仅研究蓝图'); delete generator.controls.reply.strategy_products;
    await page.locator('#quant-engineer-analyze').click();
    await page.locator('#quant-engineer-run-status').filter({ hasText: '代码成品未完成' }).waitFor();
    assert.equal(database.listStrategyProducts().length, 0);
    assert.equal(database.listPoolStrategies().length, 0);
    await page.locator('#quant-engineer-pool-status').filter({ hasText: '本次尚未保存完整组合策略' }).waitFor();
    assert.equal(await page.locator('#quant-engineer-add-to-pool').isDisabled(), true);
    assert.equal(await page.locator('#quant-engineer-strategy-library-grid button').filter({ hasText: /加入.*池/ }).count(), 0);
    await page.locator('#quant-engineer-strategy-library-grid [data-quant-open-detail="strategy"]').first().click();
    await page.locator('#quant-engineer-detail-modal:not([hidden])').waitFor();
    assert.equal(await page.locator('#quant-engineer-detail-body [data-product-publish]').count(), 0);
    await page.locator('#quant-engineer-detail-close').click();
    checks.push('模型只返回因子和骨架时明确提示代码成品未完成，不伪装为可入池策略');

    generator.controls.reply = makeProductResult('完成装配的新策略');
    await page.locator('#quant-engineer-clear').click();
    const fileText = '文件识别测试：从经营现金流和价格动量生成两个因子，绑定排序骨架并生成完整组合策略。';
    await page.locator('#quant-engineer-file').setInputFiles({ name: '组合研究资料.txt', mimeType: 'text/plain', buffer: Buffer.from(fileText) });
    await page.locator('#quant-engineer-analyze').click();
    await page.waitForFunction(() => !document.querySelector('#quant-engineer-add-to-pool').disabled);
    assert.ok(JSON.stringify(generator.requests.at(-1).body).includes(fileText));
    fs.mkdirSync(output, { recursive: true });
    await page.locator('#quant-engineer-results-title').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, 'desktop-result-entry.png') });
    await page.locator('[data-quant-result-tab="products"]').click();
    await page.locator('#quant-engineer-products [data-product-publish]:not([disabled])').waitFor();
    const product = database.listStrategyProducts()[0];
    assert.equal(await page.locator('#quant-engineer-mode-title').innerText(), '生成 API 已配置');
    assert.equal(product.definition.implementation.code, generator.controls.reply.strategy_products[0].implementation.code);
    await page.locator(`[data-product-code="${product.id}"]`).click();
    await page.locator('.quant-engineer-code code').waitFor();
    assert.equal(await page.locator('.quant-engineer-code code').textContent(), product.definition.implementation.code);
    const downloadEvent = page.waitForEvent('download');
    await page.locator('[data-product-download-code]').click();
    const download = await downloadEvent;
    assert.ok(download.suggestedFilename().endsWith('.py'));
    assert.equal(fs.readFileSync(await download.path(), 'utf8'), product.definition.implementation.code);
    fs.mkdirSync(output, { recursive: true });
    await page.screenshot({ path: path.join(output, 'desktop-code-preview.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    const codeBounds = await page.locator('.quant-engineer-code').boundingBox();
    assert.ok(codeBounds.x >= 0 && codeBounds.x + codeBounds.width <= 391, JSON.stringify(codeBounds));
    await page.screenshot({ path: path.join(output, 'mobile-code-preview.png') });
    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.locator('#quant-engineer-detail-close').click();
    checks.push('模拟模型响应经实际服务端规范化保存代码，页面可查看并下载原始代码');
    assert.equal(database.listPoolStrategies().length, 0);
    await page.locator('#quant-engineer-add-to-pool').click();
    await page.locator('#quant-engineer-products [data-product-open-pool]').waitFor();
    const published = database.listPoolStrategies()[0];
    assert.equal(published.strategyDefinition.assembly.factor_bindings.length, 2);
    const beforeFailure = database.overview().counts.analyses;
    generator.controls.providerStatus = 503;
    await page.locator('#quant-engineer-analyze').click();
    await page.locator('#quant-engineer-input-status').filter({ hasText: 'fixture_provider_failure' }).waitFor();
    assert.equal(await page.locator('#quant-engineer-run-status').innerText(), '生成失败');
    assert.equal(database.overview().counts.analyses, beforeFailure);
    assert.equal(await page.locator('#quant-engineer-add-to-pool').isDisabled(), true);
    generator.controls.providerStatus = 200;
    checks.push('已有历史结果时再次生成失败，仍显示失败且不重复保存旧结果');
    await page.locator('#quant-engineer-products [data-product-open-pool]').click();
    await page.waitForFunction(id => document.querySelector('#db-strategy').value === id, published.id);
    assert.equal(await page.locator('#db-capital').inputValue(), '234567'); assert.equal(await page.locator('#db-start').inputValue(), '2016-01-01');
    assert.equal(await page.locator('#db-validate').isDisabled(), true);
    await page.locator(`[data-br-strategy-select="${published.id}"]`).waitFor();
    checks.push('工程师组合完成后才出现成品发布入口，确认后同步回测列表及对比池并保留参数');

    await page.reload({ waitUntil: 'networkidle' }); await nav(page, 'quant-engineer');
    await page.locator('[data-quant-result-tab="products"]').click();
    await page.locator(`[data-product-card="${product.id}"] [data-product-open-pool]`).waitFor();
    const repeated = await fetch(`${base}/quant-engineer-api/strategy-products/${product.id}/publish`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmed: true }) });
    assert.equal(repeated.status, 200); assert.equal(database.listPoolStrategies().length, 1);
    checks.push('成品与入池状态刷新后保留，重复确认不新增');

    const retry = seed('失败重试组合').strategyProducts[0]; await refresh();
    const retryButton = page.locator(`[data-product-card="${retry.id}"] [data-product-publish]`); await retryButton.waitFor();
    failNextPublish = true; await retryButton.click();
    await page.locator(`[data-product-status="${retry.id}"]`).filter({ hasText: '临时测试故障' }).waitFor();
    assert.equal(await retryButton.isEnabled(), true); await retryButton.click();
    await page.locator(`[data-product-card="${retry.id}"] [data-product-open-pool]`).waitFor();
    checks.push('组合成品发布失败可重试，不误发骨架');

    const secondPage = await context.newPage(); secondPage.on('pageerror', error => errors.push(error.message));
    await secondPage.goto(base, { waitUntil: 'networkidle' }); await nav(secondPage, 'data-backtest'); await secondPage.locator('#db-fields:not([disabled])').waitFor();
    const modalProduct = seed('详情与跨标签同步组合').strategyProducts[0]; await refresh();
    await page.locator(`[data-product-detail="${modalProduct.id}"]`).click();
    await page.locator('#quant-engineer-detail-body [data-product-publish]').click();
    await page.locator('#quant-engineer-detail-body [data-product-open-pool]').waitFor();
    await secondPage.waitForFunction(id => [...document.querySelector('#db-strategy').options].some(option => option.value === id), `qe_${modalProduct.id}`);
    assert.equal(await secondPage.locator('#db-strategy').inputValue(), 'core_volume_price_trend_v1');
    await page.locator('#quant-engineer-detail-close').click();
    checks.push('成品详情确认及跨标签页同步，不改变另一页面当前所选策略');

    const multiple = makeProductResult('同骨架组合甲'), another = structuredClone(multiple.strategy_products[0]);
    another.id = 'another'; another.name = '同骨架组合乙'; another.assembly.factor_bindings[0].weight = 0.3; multiple.strategy_products.push(another);
    generator.controls.reply = multiple;
    await page.locator('#quant-engineer-material').fill('新组合识别：从相同因子与骨架生成两份不同权重的完整策略，分别确认入池。');
    await page.locator('#quant-engineer-analyze').click();
    await page.locator('#quant-engineer-add-to-pool').filter({ hasText: '选择策略加入回测池' }).waitFor();
    const chosen = database.listStrategyProducts().find(item => item.productKey === 'another');
    const countBeforeChoice = database.listPoolStrategies().length;
    await page.locator('#quant-engineer-add-to-pool').click();
    assert.equal(database.listPoolStrategies().length, countBeforeChoice);
    assert.equal(await page.locator('#quant-engineer-result-products').isVisible(), true);
    await page.locator(`[data-product-card="${chosen.id}"] [data-product-publish]`).click();
    await page.locator(`[data-product-card="${chosen.id}"] [data-product-open-pool]`).waitFor();
    assert.equal(database.listPoolStrategies().some(item => item.name === '同骨架组合甲'), false);
    assert.equal(database.listPoolStrategies().some(item => item.name === '同骨架组合乙'), true);
    checks.push('同一骨架可生成不同组合，只发布确认的成品，不发布骨架本身');
    checks.push('文件正文进入生成接口，生成结果旁入口仅绑定本次完整策略；骨架库与骨架详情没有入池按钮');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('#quant-engineer-add-to-pool').scrollIntoViewIfNeeded();
    const headerBounds = await page.locator('#quant-engineer-add-to-pool').boundingBox();
    assert.ok(headerBounds.x >= 0 && headerBounds.x + headerBounds.width <= 391, JSON.stringify(headerBounds));
    await page.screenshot({ path: path.join(output, 'mobile-result-entry.png') });
    const mobile = seed('手机端组合成品').strategyProducts[0]; await refresh();
    const mobileButton = page.locator(`[data-product-card="${mobile.id}"] [data-product-publish]`); await mobileButton.waitFor(); await mobileButton.scrollIntoViewIfNeeded();
    const bounds = await mobileButton.boundingBox(); assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 391, JSON.stringify(bounds));
    fs.mkdirSync(output, { recursive: true }); await page.screenshot({ path: path.join(output, 'mobile-confirm.png') });
    await mobileButton.click(); await page.locator(`[data-product-card="${mobile.id}"] [data-product-open-pool]`).waitFor(); await page.screenshot({ path: path.join(output, 'mobile-published.png') });
    checks.push('手机端成品确认按钮可见可用');
    assert.deepEqual(errors, []);
    fs.writeFileSync(path.join(output, 'ui-checks.json'), JSON.stringify({ scope: 'temporary_fixture_only', checks, errors, published: database.listPoolStrategies().length }, null, 2));
    console.log(JSON.stringify({ checks, errors, output }, null, 2));
  } catch (error) { console.error(JSON.stringify({ errors }, null, 2)); throw error; }
  finally { if (browser) await browser.close(); await new Promise(resolve => server.close(resolve)); results.close(); database.close(); fs.rmSync(temporary, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
