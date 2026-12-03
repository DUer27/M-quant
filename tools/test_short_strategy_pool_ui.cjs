// Runs the real local service. No mocked prices, factors, jobs or returns.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {chromium}=require(path.join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));
(async()=>{
  const executablePath=[chromium.executablePath(),'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(file=>fs.existsSync(file));
  const browser=await chromium.launch({headless:true,executablePath});
  const output=path.join(process.cwd(),'outputs/audits/short-strategy-pool-20261203');fs.mkdirSync(output,{recursive:true});
  const expected=['core_volume_price_trend_v1','kline_assisted_confirmation'];
  try{
    const page=await browser.newPage({viewport:{width:1440,height:1100},acceptDownloads:true}),errors=[];page.on('pageerror',error=>errors.push(error.message));page.setDefaultTimeout(60000);
    await page.goto('http://127.0.0.1:5555/#data-backtest',{waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>!document.querySelector('#db-run-all')?.disabled);
    const catalog=await(await page.request.get('http://127.0.0.1:5555/strategy-backtest-api/strategies')).json();
    assert.deepEqual(catalog.strategies.filter(strategy=>strategy.canRunBacktest).map(strategy=>strategy.id).sort(),[...expected].sort());
    await page.locator('#db-strategy').selectOption('kline_assisted_confirmation');
    assert.equal(await page.locator('#db-run').isDisabled(),false);
    await page.locator('#db-check-data').click();await page.waitForFunction(()=>document.querySelector('#db-preflight').textContent.includes('检查通过'));
    assert.match(await page.locator('#db-config-help').textContent(),/K线辅助确认/);
    const validationResponse=page.waitForResponse(response=>response.url().endsWith('/validate-config')&&response.request().method()==='POST');
    await page.locator('#db-validate').click();const configuration=await(await validationResponse).json();assert.equal(configuration.config.strategy.id,'kline_assisted_confirmation');assert.equal(configuration.config.strategy.variant,'historical_ohlcv_kline_240_v1');
    const startedAt=new Date().toISOString(),submitted=[];
    page.on('request',request=>{if(request.method()==='POST'&&request.url().endsWith('/strategy-backtest-api/runs'))submitted.push(request.postDataJSON());});
    await page.locator('#db-run-all').click();
    await page.waitForFunction(()=>document.querySelector('#db-batch-status').textContent.includes('批量回测结束'),null,{timeout:180000});
    assert.deepEqual(submitted.map(config=>config.strategy.id),expected);
    const allJobs=(await(await page.request.get('http://127.0.0.1:5555/strategy-backtest-api/runs')).json()).runs;
    const jobs=allJobs.filter(job=>job.createdAt>=startedAt&&expected.includes(job.strategyId));assert.equal(jobs.length,2);
    const reports=[];
    for(const job of jobs){assert.equal(job.status,'succeeded',job.error);assert.equal(job.database.status,'saved');const report=await(await page.request.get('http://127.0.0.1:5555/strategy-backtest-api/runs/'+job.runId+'/result')).json();assert.equal(report.strategy.id,job.strategyId);assert.equal(report.config.strategy.id,job.strategyId);assert.equal(report.observations,20);assert.equal(report.dataAudit.symbols,300);assert.ok(Object.values(report.checks).every(value=>value!==false));reports.push(report);}
    assert.notEqual(reports[0].fills.length,reports[1].fills.length);assert.notDeepEqual(reports[0].signals.map(signal=>signal.selectedCodes),reports[1].signals.map(signal=>signal.selectedCodes));
    const kline=reports.find(report=>report.strategy.id==='kline_assisted_confirmation'),core=reports.find(report=>report.strategy.id==='core_volume_price_trend_v1');
    assert.match(await page.locator('#db-execution-summary').textContent(),/K线辅助确认/);
    await page.locator('[data-db-detail=trades]').click();assert.equal(await page.locator('#db-detail-table tbody tr').count(),kline.fills.length);
    await page.locator('#db-open-log').click();assert.ok(await page.locator('.db-execution-log p').count()>0);await page.locator('#db-close-log').click();
    const download=page.waitForEvent('download');await page.locator('#db-export-report').click();await(await download).saveAs(path.join(output,'kline-export.json'));assert.equal(JSON.parse(fs.readFileSync(path.join(output,'kline-export.json'),'utf8')).runId,kline.runId);
    const historyLabels=await page.locator('#db-history option').allTextContents();assert.ok(historyLabels.length>1);
    await page.waitForFunction(()=>document.querySelector('[data-br=message]').textContent.includes('结果库已连接'));
    const database=page.locator('#backtest-database-panel');
    for(const id of expected)await database.locator(`[data-br-strategy-select="${id}"]`).check();
    await database.locator('[data-br=group]').selectOption('same_period');
    await database.locator('[data-br=reference]').selectOption('core:'+core.runId);
    const compared=page.waitForResponse(response=>response.url().endsWith('/database/compare')&&response.request().method()==='POST');await database.locator('[data-br=compare]').click();const compareResponse=await compared;assert.equal(compareResponse.status(),200);const comparison=await compareResponse.json();
    assert.equal(comparison.rows.length,2);assert.equal((comparison.unavailable||[]).length,0);assert.equal(await database.locator('[data-br=comparison-rows] tr').count(),2);
    const comparisonCharts=database.locator('[data-br=comparison-charts]');await comparisonCharts.waitFor({state:'visible'});assert.ok(await comparisonCharts.locator('.bc-card').count()>0);
    for(const figure of await comparisonCharts.locator('.bc-card').all()){await figure.scrollIntoViewIfNeeded();await page.waitForTimeout(1100);}
    const pause=page.locator('.db-layout').getByRole('button',{name:'暂停',exact:true});if(await pause.count())await pause.click();
    const seek=page.locator('.db-layout input[type=range]');if(await seek.count()){await seek.evaluate(node=>{node.value=node.max;node.dispatchEvent(new Event('input',{bubbles:true}));});}
    await page.locator('.db-layout').screenshot({path:path.join(output,'desktop.png')});await comparisonCharts.screenshot({path:path.join(output,'comparison.png')});
    await page.setViewportSize({width:390,height:844});await page.locator('.db-layout').screenshot({path:path.join(output,'mobile.png')});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);
    await page.locator('#db-strategy').selectOption('capital_follow_v0');assert.equal(await page.locator('#db-run').isDisabled(),true);
    assert.deepEqual(errors,[]);
    const result={checkedAt:new Date().toISOString(),status:'passed',liveApplication:true,batchSubmitted:submitted.map(config=>config.strategy),samePeriodComparison:true,comparisonRows:comparison.rows.length,desktop:true,mobileNoOverflow:true,logs:true,jsonExportMatches:true,unsupportedStrategyBlocked:true,errors,
      reports:reports.map(report=>({runId:report.runId,strategyId:report.strategy.id,strategyName:report.strategy.name,variant:report.strategy.variant,range:report.actualRange,observations:report.observations,fills:report.fills.length,metrics:report.metrics,finalAccount:report.finalAccount,checks:report.checks,formulaSha256:report.provenance.formulaSha256,reportPath:path.join('outputs/core-backtest/runs',report.runId,'REPORT.md')}))};
    fs.writeFileSync(path.join(output,'validation.json'),JSON.stringify(result,null,2));fs.writeFileSync(path.join(output,'comparison.json'),JSON.stringify(comparison,null,2));console.log(JSON.stringify(result,null,2));
  }catch(error){console.error(error);throw error;}finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
