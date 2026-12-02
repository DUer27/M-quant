// 仅查看已有真实回测及提交只读对比请求，不创建或保存新回测。
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
(async()=>{
  const {chromium}=require(path.join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));
  const executablePath=[chromium.executablePath(),'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p=>fs.existsSync(p));
  const browser=await chromium.launch({headless:true,executablePath}),errors=[],runs=[];
  try{
    const page=await browser.newPage({viewport:{width:1440,height:1100},reducedMotion:'no-preference'});page.on('pageerror',e=>errors.push(e.message));
    page.on('request',r=>{if(r.method()==='POST'&&/strategy-backtest-api\/(?:short\/|annual\/)?runs$/.test(r.url()))runs.push(r.url());});
    await page.goto((process.env.M_QUANT_RESULTS_URL||'http://127.0.0.1:5555')+'/#data-backtest',{waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>document.querySelector('[data-br=message]')?.textContent.includes('结果库已连接'));
    const root=page.locator('#backtest-database-panel');await root.locator('[data-br=run-history]>summary').click();
    const count=await root.locator('[data-br-select]').count();assert.ok(count>0);
    for(let i=0;i<Math.min(3,count);i++)await root.locator('[data-br-select]').nth(i).check();
    await root.locator('[data-br=group]').selectOption('full');
    const compared=page.waitForResponse(r=>r.url().endsWith('/database/compare')&&r.request().method()==='POST');await root.locator('[data-br=compare]').click();const response=await compared;assert.equal(response.status(),200);const data=await response.json();
    const graph=root.locator('[data-br=comparison-charts]');await graph.waitFor({state:'visible'});assert.equal(await graph.locator('.bc-card').count(),6);
    const card=graph.locator('[data-bc-metric=strategy_return]');await card.scrollIntoViewIfNeeded();
    await page.waitForFunction(()=>document.querySelector('[data-bc-metric=strategy_return]')?.getAnimations({subtree:true}).some(a=>a.currentTime>0));
    const period=await graph.locator('[data-bc=period]').inputValue(),rows=data.rows.filter(row=>String(row.period)===period);
    const values=await card.locator('[data-bc-bar]').evaluateAll(nodes=>nodes.map(node=>node.dataset.value===''?null:Number(node.dataset.value)));
    assert.deepEqual(values,rows.map(row=>row.metrics.strategy_return));
    const output=path.join(process.cwd(),'outputs/audits/comparison-charts-20261201');fs.mkdirSync(output,{recursive:true});
    for(const figure of await graph.locator('.bc-card').all()){await figure.scrollIntoViewIfNeeded();await page.waitForTimeout(1050);}
    await graph.screenshot({path:path.join(output,'live-desktop.png')});
    await graph.locator('[data-bc=group]').selectOption('all');assert.equal(await graph.locator('.bc-card').count(),20);
    await graph.locator('[data-bc=group]').selectOption('trade');assert.equal(await graph.locator('.bc-card').count(),4);
    await page.setViewportSize({width:390,height:844});await graph.screenshot({path:path.join(output,'live-mobile.png')});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);
    assert.equal(await root.locator('[data-br=comparison-rows] tr').count(),data.rows.length);assert.deepEqual(errors,[]);assert.deepEqual(runs,[]);
    const result={ok:true,liveApplication:true,comparedRows:data.rows.length,chartValuesMatchApi:true,all20NumericMetrics:true,tradeCharts:true,mobileNoOverflow:true,errors,newRuns:runs};fs.writeFileSync(path.join(output,'live-validation.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
