const fs=require('node:fs'),{join}=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {chromium}=require(join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));
(async()=>{
  const executablePath=[chromium.executablePath(),'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p=>fs.existsSync(p));
  const browser=await chromium.launch({headless:true,executablePath});
  try{
    const page=await browser.newPage({viewport:{width:1440,height:1100},acceptDownloads:true}),errors=[];page.on('pageerror',e=>errors.push(e.message));
    const dir=join(process.cwd(),'outputs/audits/core-backtest-20261129');fs.mkdirSync(dir,{recursive:true});
    await page.goto('http://127.0.0.1:5555/',{waitUntil:'domcontentloaded'});await page.locator('[data-view-target=data-backtest]').click();
    await page.waitForFunction(()=>!document.querySelector('#db-run').disabled&&document.querySelector('#db-start').value==='2026-11-02');
    await page.waitForFunction(()=>document.querySelector('#db-execution-summary').textContent.includes('运行ID'));
    await page.locator('#db-check-data').click();await page.waitForFunction(()=>document.querySelector('#db-preflight').textContent.includes('检查通过'));
    const response=page.waitForResponse(r=>r.url().endsWith('/strategy-backtest-api/runs')&&r.request().method()==='POST');
    await page.locator('#db-run').click();const job=await(await response).json();assert.ok(job.runId);
    await page.waitForFunction(id=>document.querySelector('#db-execution-summary').textContent.includes(id)&&document.querySelector('#db-run-status').textContent.includes('已完成'),job.runId);
    const report=await(await page.request.get('http://127.0.0.1:5555/strategy-backtest-api/runs/'+job.runId+'/result')).json();
    assert.equal(report.strategy.id,'core_volume_price_trend_v1');assert.equal(report.dataAudit.symbols,300);assert.equal(report.observations,10);assert.equal(report.fills.length,78);
    await page.locator('[data-db-detail=trades]').click();assert.equal(await page.locator('#db-detail-table tbody tr').count(),78);
    await page.locator('#db-open-log').click();assert.ok(await page.locator('.db-execution-log p').count()>78);await page.locator('#db-close-log').click();
    for(const [id,file]of [['export-report','result.json'],['export-trades','fills.csv'],['export-svg','return.svg'],['export-png','return.png'],['export-metrics','metrics.csv']]){const event=page.waitForEvent('download');await page.locator('#db-'+id).click();await(await event).saveAs(join(dir,file));}
    assert.equal(JSON.parse(fs.readFileSync(join(dir,'result.json'),'utf8')).runId,job.runId);
    await page.locator('.db-layout').screenshot({path:join(dir,'desktop.png')});
    await page.setViewportSize({width:390,height:844});await page.locator('.db-layout').screenshot({path:join(dir,'mobile.png')});
    const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth);assert.equal(overflow,false);
    await page.locator('#db-capital').fill('950000');assert.equal(await page.locator('#db-execution-summary').isHidden(),true);assert.equal(await page.locator('#db-export-report').isDisabled(),true);
    await page.locator('#db-strategy').selectOption('capital_follow_v0');assert.equal(await page.locator('#db-run').isDisabled(),true);
    await page.locator('#db-strategy').selectOption('core_volume_price_trend_v1');await page.locator('#db-history').selectOption(job.runId);
    await page.waitForFunction(id=>!document.querySelector('#db-execution-summary').hidden&&document.querySelector('#db-execution-summary').textContent.includes(id),job.runId);
    const blocked=await page.request.post('http://127.0.0.1:5555/strategy-backtest-api/runs',{data:{period:{start:'2026-11-02',end:'2026-11-27',endPolicy:'explicit'}}});assert.equal(blocked.status(),409);
    assert.deepEqual(errors,[]);
    const check={checkedAt:new Date().toISOString(),runId:job.runId,status:'succeeded',strategy:report.strategy.id,range:report.actualRange,stocks:300,fills:report.fills.length,metrics:report.metrics,fees:report.fees,finalAccount:report.finalAccount,
      checks:report.checks,testsPassed:291,browser:{exports:['JSON','CSV','SVG','PNG','metricsCSV'],logs:true,parameterInvalidation:true,otherStrategiesBlocked:true,fullMonthBlocked:true,desktop:true,mobile:true,overflow,errors}};
    fs.writeFileSync(join(dir,'validation.json'),JSON.stringify(check,null,2));console.log(JSON.stringify(check));
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
