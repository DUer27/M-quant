const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {chromium}=require(path.join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));

(async()=>{
  const root=path.resolve(__dirname,'..'),platform=path.join(root,'platform/quant-factor-platform');
  const {createResultsDatabase}=await import(pathToFileURL(path.join(platform,'backtest/results-database.mjs')));
  const {createResultsApi}=await import(pathToFileURL(path.join(platform,'backtest/results-api.mjs')));
  let server,db,temporary;
  if(!process.env.M_QUANT_RESULTS_URL){
    temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mquant-results-ui-'));db=createResultsDatabase({projectRoot:temporary});
    // 测试库只复制已成功的真实报告；不运行新策略，不向生产库写合成结果。
    for(const [engine,folder]of Object.entries({core:'core-backtest',short:'short-backtest',annual:'long-backtest'})){
      const runs=path.join(root,'outputs',folder,'runs');if(!fs.existsSync(runs))continue;
      for(const id of fs.readdirSync(runs)){
        const jobPath=path.join(runs,id,'job.json'),reportPath=path.join(runs,id,'result.json');if(!fs.existsSync(jobPath)||!fs.existsSync(reportPath))continue;
        const job=JSON.parse(fs.readFileSync(jobPath,'utf8'));if(job.status==='succeeded')db.archive(engine,job,JSON.parse(fs.readFileSync(reportPath,'utf8')));
      }
    }
    const sendJson=(res,value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
    const definitions=JSON.parse(fs.readFileSync(path.join(platform,'data/strategy-definitions.json'),'utf8'));
    const handler=createResultsApi({database:db,sendJson,getStrategies:()=>definitions,readJsonBody:async req=>{let text='';for await(const chunk of req)text+=chunk;return JSON.parse(text||'{}');}});
    const markup=fs.readFileSync(path.join(platform,'index.html'),'utf8');
    const panel=markup.slice(markup.indexOf('<section id="backtest-database-panel"'),markup.indexOf('<section id="annual-backtest-panel"'));
    server=http.createServer(async(req,res)=>{try{
      const route=new URL(req.url,'http://localhost').pathname;if(await handler(req,res,route))return;
      if(route==='/'){res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/assets/styles.css"><link rel="stylesheet" href="/assets/data-backtest.css"><link rel="stylesheet" href="/assets/backtest-database.css"><main class="db-page" style="max-width:100%;padding:20px">'+panel+'</main><script type="module" src="/assets/backtest-database.js"></script></html>');return;}
      if(/^\/assets\/[a-z0-9.-]+$/.test(route)){const file=path.join(platform,route);if(fs.existsSync(file)){res.writeHead(200,{'Content-Type':route.endsWith('.js')?'text/javascript':'text/css'});res.end(fs.readFileSync(file));return;}}
      sendJson(res,{},404);
    }catch(e){sendJson(res,{error:e.message},500);}});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  }
  const url=process.env.M_QUANT_RESULTS_URL||'http://127.0.0.1:'+server.address().port;
  const executablePath=[chromium.executablePath(),'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p=>fs.existsSync(p));
  const browser=await chromium.launch({headless:true,executablePath});
  try{
    const page=await browser.newPage({viewport:{width:1440,height:1100},acceptDownloads:true}),errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(url);if(await page.locator('[data-view-target="data-backtest"]').count())await page.locator('[data-view-target="data-backtest"]').click();
    await page.waitForFunction(()=>document.querySelector('[data-br="message"]')?.textContent.includes('结果库已连接'));
    const base=url+'/strategy-backtest-api/database',overview=await(await page.request.get(base)).json();
    const projectRuns=overview.strategies.filter(s=>s.engine!=='short').reduce((n,s)=>n+s.runs,0);
    const validationRuns=overview.strategies.filter(s=>s.engine==='short').reduce((n,s)=>n+s.runs,0);
    const projectPool=overview.strategyPool.filter(s=>s.category==='project'),pending=projectPool.find(s=>s.runs===0),ready=projectPool.find(s=>s.runs>0);
    let manualSaveControls=false;
    assert.ok(projectPool.length>1);assert.ok(pending);assert.ok(ready);
    assert.equal(await page.locator('[data-br="engine"]').inputValue(),'project');
    assert.equal(Number((await page.locator('[data-br="count"]').innerText()).replaceAll(',','')),overview.runs);
    assert.equal(await page.locator('[data-br-strategy-select]').count(),projectPool.length);
    assert.equal(await page.locator('[data-br="strategy"] option').count(),projectPool.length+1);
    assert.doesNotMatch(await page.locator('[data-br="strategy-pool"]').innerText(),/沪深300|中证500|\d+\.\d+%/);
    assert.doesNotMatch(await page.locator('.br-run-scroll thead').innerText(),/收益|回撤|夏普|基准|股票池/);
    assert.equal(await page.locator('[data-br="comparison"]').isHidden(),true);
    assert.equal(await page.locator('[data-br="group"]').inputValue(),'same_period');
    assert.ok(await page.locator('[data-br="reference"]').inputValue());
    if(await page.locator('#db-save-result').count()){
      await page.waitForFunction(()=>!document.querySelector('#db-save-result').disabled);
      const receiptPromise=page.waitForResponse(response=>response.url().endsWith('/strategy-backtest-api/database/save')&&response.request().method()==='POST');
      await page.locator('#db-save-result').click();const receipt=await(await receiptPromise).json();assert.equal(receipt.saved,true);assert.equal(receipt.alreadySaved,true);
      await page.waitForFunction(()=>document.querySelector('#db-save-status').textContent.includes('已保存：'));
      await page.locator('#db-compare-result').click();await page.waitForFunction(()=>document.querySelector('[data-br="selected"]').textContent.includes('已选1项'));
      assert.equal(await page.locator('[data-br="reference"]').inputValue(),receipt.id);assert.equal(await page.locator('[data-br="group"]').inputValue(),'same_period');
      assert.equal((await(await page.request.get(base)).json()).runs,overview.runs);await page.locator('[data-br="clear"]').click();manualSaveControls=true;
    }
    await page.locator(`[data-br-strategy-select="${ready.id}"]`).check();await page.locator(`[data-br-strategy-select="${pending.id}"]`).check();
    await page.locator('[data-br="compare"]').click();await page.locator('[data-br="comparison"]').waitFor({state:'visible'});
    assert.equal(await page.locator('[data-br="unavailable"] li').count(),1);assert.match(await page.locator('[data-br="unavailable"]').innerText(),/暂无可比较指标/);
    assert.ok(await page.locator('[data-br="comparison-rows"] tr').count()>=1);assert.match(await page.locator('[data-br="comparison-rows"]').innerText(),/沪深300/);
    assert.match(await page.locator('[data-br="comparison-note"]').innerText(),/参照回测/);
    await page.locator('[data-br="clear"]').click();await page.locator(`[data-br-strategy-select="${pending.id}"]`).check();await page.locator('[data-br="compare"]').click();await page.locator('[data-br="comparison"]').waitFor({state:'visible'});
    assert.equal(await page.locator('[data-br="unavailable"] li').count(),1);assert.equal(await page.locator('[data-br="export"]').isDisabled(),true);assert.equal(await page.locator('[data-br="comparison-rows"] td').count(),1);
    await page.locator('[data-br="clear"]').click();
    await page.locator('[data-br="group"]').selectOption('year');
    await page.locator('[data-br="run-history"] summary').click();
    assert.equal(await page.locator('[data-br-select]').count(),Math.min(20,projectRuns));assert.ok(projectRuns>=2);
    await page.locator('[data-br-select]').nth(0).check();await page.locator('[data-br-select]').nth(1).check();
    await page.locator('[data-br="compare"]').click();await page.locator('[data-br="comparison"]').waitFor({state:'visible'});
    assert.ok(await page.locator('[data-br="comparison-rows"] tr').count()>=2);
    assert.match(await page.locator('[data-br="warnings"]').innerText(),/部分区间/);
    const csvDownload=page.waitForEvent('download');await page.locator('[data-br="export"]').click();const csv=await csvDownload;
    const stream=await csv.createReadStream();let csvText='';for await(const chunk of stream)csvText+=chunk.toString('utf8');assert.match(csvText,/最大回撤/);assert.match(csvText,/策略版本/);assert.match(csvText,/可比口径哈希/);assert.match(csvText,/夏普比率/);
    await page.locator('[data-br-detail]').first().click();await page.locator('[data-br="detail"]').waitFor({state:'visible'});
    assert.equal(await page.locator('.br-metrics>div').count(),21);assert.match(await page.locator('[data-br="detail-body"]').innerText(),/数据|回测|实际区间/);
    await page.locator('[data-br="close-detail"]').click();
    const reportDownload=page.waitForEvent('download');await page.locator('[data-br-report]').first().click();const jsonDownload=await reportDownload;
    const jsonStream=await jsonDownload.createReadStream();let jsonText='';for await(const chunk of jsonStream)jsonText+=chunk.toString('utf8');assert.equal(JSON.parse(jsonText).status,'succeeded');
    await page.locator('[data-br="group"]').selectOption('decade');assert.equal(await page.locator('[data-br="comparison"]').isHidden(),true);await page.locator('[data-br="compare"]').click();await page.locator('[data-br="comparison"]').waitFor({state:'visible'});assert.match(await page.locator('[data-br="comparison-rows"]').innerText(),/2020年代/);
    await page.locator('[data-br="group"]').selectOption('custom');await page.locator('[data-br="custom-start"]').fill('2099-01-01');await page.locator('[data-br="custom-end"]').fill('2099-12-31');await page.locator('[data-br="compare"]').click();await page.locator('[data-br="comparison"]').waitFor({state:'visible'});assert.match(await page.locator('[data-br="comparison-rows"]').innerText(),/没有已保存净值/);assert.equal(await page.locator('[data-br="export"]').isDisabled(),true);
    await page.locator('[data-br="group"]').selectOption('year');await page.locator('[data-br="compare"]').click();await page.locator('[data-br="comparison"]').waitFor({state:'visible'});
    const audit=path.join(root,'outputs/audits/backtest-database-20261201');fs.mkdirSync(audit,{recursive:true});
    await page.locator('.br-scroll').evaluateAll(elements=>elements.forEach(element=>element.scrollLeft=0));
    await page.locator('#backtest-database-panel').screenshot({path:path.join(audit,'desktop.png')});
    await page.setViewportSize({width:390,height:844});await page.locator('#backtest-database-panel').screenshot({path:path.join(audit,'mobile.png')});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
    const layout=await page.locator('#backtest-database-panel').evaluate(panel=>({width:panel.clientWidth,stats:panel.querySelector('.br-stats').getBoundingClientRect().width,filters:panel.querySelector('.br-filters').getBoundingClientRect().width,comparison:panel.querySelector('.br-comparison').getBoundingClientRect().width}));
    assert.ok(layout.stats<=layout.width&&layout.filters<=layout.width&&layout.comparison<=layout.width,JSON.stringify(layout));
    await page.locator('[data-br="engine"]').selectOption('short');await page.waitForFunction(expected=>document.querySelectorAll('[data-br-select]').length===Math.min(20,expected),validationRuns);
    assert.equal(await page.locator('[data-br="selected"]').innerText(),'已选0项，最多10项');if(validationRuns)assert.match(await page.locator('[data-br="runs"]').innerText(),/独立验证策略/);
    await page.locator('[data-br="engine"]').selectOption('project');await page.waitForFunction(expected=>document.querySelectorAll('[data-br-select]').length===Math.min(20,expected),projectRuns);
    await page.locator('[data-br="start-year"]').fill('2009');await page.locator('[data-br="end-year"]').fill('2019');await page.locator('[data-br="filters"] button[type="submit"]').click();await page.waitForFunction(()=>document.querySelector('[data-br="pagination"]').textContent.includes('0条'));
    assert.match(await page.locator('[data-br="runs"]').innerText(),/暂无成功回测记录/);assert.deepEqual(errors,[]);
    const result={status:'passed',source:url,archivedRuns:overview.runs,projectRuns,listedProjectStrategies:projectPool.length,manualSaveControls,samePeriodAlignment:true,unrunStrategiesVisible:true,selectionMetricsHidden:true,benchmarksOnlyInComparison:true,all21Metrics:true,yearComparison:true,decadeComparison:true,missingEraNotFabricated:true,csvExport:true,jsonExport:true,validationSeparated:true,mobileNoOverflow:true,pageErrors:errors};
    fs.writeFileSync(path.join(audit,'browser-validation.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
  }finally{
    await browser.close();if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}db?.close();if(temporary)fs.rmSync(temporary,{recursive:true,force:true});
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
