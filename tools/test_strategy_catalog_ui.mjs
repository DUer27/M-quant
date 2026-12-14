import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isStrategyPoolEntry} from '../platform/quant-factor-platform/strategy-pool-policy.mjs';

const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const base=process.env.MQUANT_TEST_URL||'http://127.0.0.1:5555';
const root=fileURLToPath(new URL('../',import.meta.url));
const output=process.env.MQUANT_UI_OUTPUT||join(root,'outputs/audits/strategy-catalog-current');
await mkdir(output,{recursive:true});
const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{channel:'msedge'})});
const checks=[],errors=[];
try{
  const page=await browser.newPage({viewport:{width:1440,height:1100},acceptDownloads:false});
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(base+'/#data-backtest',{waitUntil:'domcontentloaded'});
  await page.locator('#data-backtest-view.active').waitFor();
  await page.locator('#db-fields:not([disabled])').waitFor();
  const registry=await(await fetch(base+'/strategy-backtest-api/strategies')).json();
  const options=await page.locator('#db-strategy option').evaluateAll(rows=>rows.map(row=>row.value));
  assert.deepEqual(options.sort(),registry.strategies.map(row=>row.id).sort());
  assert.ok(registry.strategies.every(isStrategyPoolEntry),'策略池目录不应包含已移出的研究策略');
  assert.ok(!options.includes('structured_reversal_csi500_v1'),'长江结构化反转已移出可回测策略池');
  assert.ok(registry.strategies.length>1);
  assert.equal(await page.locator('#db-strategy').inputValue(),'core_volume_price_trend_v1');
  assert.match(await page.locator('#db-strategy-adaptation').innerText(),/信号适配已实现/);
  assert.equal(registry.canRunBacktest,false);
  checks.push('真实项目策略池数量与界面一致，默认策略ID保持不变');
  // The optional full archive is ignored by Git. Explicit dates let a clean
  // checkout exercise the real missing-data gates without assuming its audit
  // summary exists to resolve a previous-trading-day end date.
  await page.locator('#db-end-policy').selectOption('explicit');
  await page.locator('#db-end').fill('2026-09-11');
  async function checkPreflight(strategyId, blockerCode, message){
    const response=page.waitForResponse(row=>new URL(row.url()).pathname==='/strategy-backtest-api/preflight'&&row.request().method()==='POST');
    await page.locator('#db-check-data').click();
    const returned=await response,result=await returned.json();
    assert.equal(returned.status(),200,JSON.stringify(result));
    assert.equal(result.strategy.id,strategyId);
    assert.equal(result.canRunBacktest,false);
    assert.equal(result.decision,'blocked');
    assert.equal(result.signalTiming,'after_close');
    assert.equal(result.executionTiming,'next_open');
    for(const name of ['metrics','trades','dailyNav'])assert.equal(result[name],null,name);
    assert.ok(result.blockers.some(blocker=>blocker.code===blockerCode),blockerCode);
    await page.locator('#db-preflight').getByText(/未运行策略交易/).waitFor();
    assert.match(await page.locator('#db-preflight').innerText(),message);
    assert.match(await page.locator('#db-preflight').locator('strong').innerText(),/实际回测未放行/);
    return result;
  }
  await checkPreflight('core_volume_price_trend_v1','adjustment_factors',/不复权日线/);
  assert.match(await page.locator('#db-preflight').innerText(),/不复权日线/);
  assert.match(await page.locator('#db-preflight').innerText(),/下一交易日开盘/);
  assert.equal(await page.getByRole('button',{name:'运行回测 · 待开放',exact:true}).isEnabled(),false);
  const templateMetrics=await page.locator('#db-primary-metrics .db-primary-card strong').allTextContents();
  assert.equal(templateMetrics.length,4);
  assert.ok(templateMetrics.every(value=>value.trim()==='--'));
  checks.push('历史档案门禁保持关闭，未生成收益或假成交，时序仍为次日开盘');
  await page.locator('#db-strategy').selectOption('jq_quality_profit_liquidity_v1');
  assert.match(await page.locator('#db-strategy-adaptation').innerText(),/财报接口已预留/);
  assert.match(await page.locator('#db-strategy').locator('option:checked').innerText(),/财报型，后续接入/);
  assert.equal(await page.locator('#db-validate').isEnabled(),false);
  await checkPreflight('jq_quality_profit_liquidity_v1','point_in_time_financials',/当时已公告的财务数据/);
  checks.push('财报型策略保留并标注后续接入，不套用量价适配器');
  await page.locator('#db-strategy').selectOption('capital_follow_v0');
  assert.equal(await page.locator('#db-validate').isEnabled(),false);
  await checkPreflight('capital_follow_v0','historical_capital_flow',/历史资金流字段/);
  checks.push('资金策略明确缺少历史资金字段，不使用价格代理替代');
  await page.locator('#db-strategy').selectOption('core_volume_price_trend_v1');
  await checkPreflight('core_volume_price_trend_v1','execution_engine',/下一交易日开盘/);
  await page.screenshot({path:join(output,'data-backtest-strategies-desktop.png')});
  await page.setViewportSize({width:390,height:844});
  const overflow=await page.evaluate(()=>({width:innerWidth,content:document.documentElement.scrollWidth}));
  assert.ok(overflow.content<=overflow.width+1,JSON.stringify(overflow));
  await page.screenshot({path:join(output,'data-backtest-strategies-mobile.png')});
  checks.push('桌面及手机宽度无横向溢出');
  await page.locator('#db-open-pool').click();
  await page.locator('#strategy-library-view.active').waitFor();
  await page.locator('#strategy-live-list > *').first().waitFor();
  checks.push('按钮可打开研究与策略内现有策略池，策略卡片实际可见');
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,count:registry.strategies.length,checks,errors},null,2));
}finally{await browser.close();}
