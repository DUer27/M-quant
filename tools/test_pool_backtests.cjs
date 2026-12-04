// 隔离HTTP/浏览器验收：使用真实冻结输入重新执行，运行和结果库仅写临时目录。
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||path.join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));
(async()=>{
  const project=path.resolve(__dirname,'..'),platform=path.join(project,'platform/quant-factor-platform'),root=fs.mkdtempSync(path.join(os.tmpdir(),'mquant-pool-http-'));
  const load=file=>import(pathToFileURL(path.join(platform,file)));
  const {createStrategyBacktestService}=await load('backtest/service.mjs'),{POOL_STRATEGIES,POOL_DEFERRED}=await load('backtest/pool-strategies.mjs');
  const runnableCount=2+POOL_STRATEGIES.length,ohlcvStrategies=POOL_STRATEGIES.filter(strategy=>strategy.mode==='ohlcv_rank');
  const output=process.env.MQUANT_UI_OUTPUT||path.join(project,'outputs/audits/pool-backtests-20261203');fs.mkdirSync(output,{recursive:true});
  const core=JSON.parse(fs.readFileSync(path.join(project,'outputs/core-backtest/latest-snapshot.json'))),coreDir=path.join(root,'outputs/core-backtest/snapshots',core.snapshotId);fs.mkdirSync(coreDir,{recursive:true});
  fs.copyFileSync(path.join(project,'outputs/core-backtest/snapshots',core.snapshotId,'data.json'),path.join(coreDir,'data.json'));fs.writeFileSync(path.join(root,'outputs/core-backtest/latest-snapshot.json'),JSON.stringify(core));
  for(const spec of POOL_STRATEGIES){const source=path.join(project,'outputs/pool-backtest/inputs',spec.id),manifest=JSON.parse(fs.readFileSync(path.join(source,'latest.json'))),target=path.join(root,'outputs/pool-backtest/inputs',spec.id);fs.mkdirSync(target,{recursive:true});fs.copyFileSync(path.join(source,manifest.snapshotId+'.json'),path.join(target,manifest.snapshotId+'.json'));fs.copyFileSync(path.join(source,'latest.json'),path.join(target,'latest.json'));}
  const definitions=[{id:'core_volume_price_trend_v1',name:'核心量价趋势策略 v1'},{id:'kline_assisted_confirmation',name:'K线辅助确认策略'},...POOL_STRATEGIES,...Object.entries(POOL_DEFERRED).map(([id,row])=>({id,name:({'capital_follow_v0':'资金跟随策略 v0','money_flow_kline_confirmation_v0':'资金＋K线策略','jq_quality_profit_liquidity_v1':'JQ质量利润流动性策略 v1'})[id]||id,status:row.stage}))];
  const sendJson=(res,data,status=200)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
  const readJsonBody=async req=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);return JSON.parse(Buffer.concat(chunks).toString());};
  const service=createStrategyBacktestService({projectRoot:root,getDefinitions:()=>definitions,sendJson,readJsonBody});
  const html=fs.readFileSync(path.join(platform,'index.html'),'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'').replace('</body>',`<script>document.querySelectorAll('[data-view-target]').forEach(button=>button.addEventListener('click',()=>{document.querySelectorAll('.view').forEach(view=>view.classList.toggle('active',view.id===button.dataset.viewTarget+'-view'));window.dispatchEvent(new CustomEvent('platform:viewchange',{detail:{view:button.dataset.viewTarget}}));}));</script><script type="module" src="/assets/data-backtest.js"></script><script type="module" src="/assets/backtest-database.js"></script></body>`);
  const server=http.createServer(async(req,res)=>{try{const pathname=new URL(req.url,'http://localhost').pathname;if(await service(req,res,pathname))return;if(pathname==='/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(html);}const file=path.resolve(platform,'.'+pathname);if(!file.startsWith(platform+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile())return sendJson(res,{error:'验收接口不存在'},404);res.writeHead(200,{'Content-Type':{'.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'}[path.extname(file)]||'application/octet-stream'});res.end(fs.readFileSync(file));}catch(error){sendJson(res,{error:error.message},500);}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+server.address().port;let browser;const errors=[],checks=[];
  const request=async route=>{const response=await fetch(base+'/strategy-backtest-api/'+route);assert.equal(response.status,200);return response.json();};
  try{
    browser=await chromium.launch({headless:true,channel:'msedge'});const context=await browser.newContext({viewport:{width:1440,height:1050}}),page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));
    await page.goto(base,{waitUntil:'networkidle'});await page.locator('[data-view-target="data-backtest"]').click();await page.locator('#db-fields:not([disabled])').waitFor();
    const catalog=await request('strategies');assert.equal(catalog.strategies.filter(row=>row.canRunBacktest).length,runnableCount);for(const id of ['capital_follow_v0','money_flow_kline_confirmation_v0','jq_quality_profit_liquidity_v1'])assert.equal(catalog.strategies.find(row=>row.id===id).canRunBacktest,false);
    checks.push(runnableCount+'条策略按真实输入开放；资金流、财报、分钟及不完整研究路线未伪装为可运行');
    await page.locator('#db-capital').fill('234567');await page.locator('#db-strategy').selectOption(POOL_STRATEGIES[1].id);
    assert.equal(await page.locator('#db-start').inputValue(),'2025-10-09');assert.equal(await page.locator('#db-end').inputValue(),'2025-12-31');assert.equal(await page.locator('#db-universe').inputValue(),'csi500');assert.equal(await page.locator('#db-benchmark').inputValue(),'000905.XSHG');assert.equal(await page.locator('#db-capital').inputValue(),'234567');
    await page.locator('#db-check-data').click();await page.locator('#db-preflight').filter({hasText:'区间检查通过'}).waitFor();assert.ok(!(await page.locator('#db-preflight').innerText()).includes('未找到可用快照'));
    checks.push('切换新策略正确载入独立日期、股票池及基准，保留资金设置，数据检查读取真实快照');
    for(const strategy of ohlcvStrategies){
      await page.locator('#db-strategy').selectOption(strategy.id);assert.equal(await page.locator('#db-start').inputValue(),'2026-11-02');assert.equal(await page.locator('#db-end').inputValue(),'2026-11-27');assert.equal(await page.locator('#db-universe').inputValue(),'csi300');assert.equal(await page.locator('#db-benchmark').inputValue(),'000300.XSHG');assert.equal(await page.locator('#db-selection').inputValue(),'10');assert.equal(await page.locator('#db-capital').inputValue(),'234567');assert.equal(await page.locator('#db-run').isDisabled(),false);
    }
    if(ohlcvStrategies.length){checks.push('新增六个日线组合使用原短期日期、沪深300、Top10，六个下拉项均可选择并运行');await page.locator('#db-strategy').selectOption(ohlcvStrategies[0].id);}
    await page.locator('#db-run').click();await page.locator('#db-run-status').filter({hasText:'已完成'}).waitFor({timeout:120000});
    await page.locator('#db-run-all:not([disabled])').waitFor();
    await page.locator('#db-run-all').click();await page.locator('#db-batch-status').filter({hasText:'批量回测结束'}).waitFor({timeout:180000});
    assert.ok(!(await page.locator('#db-batch-status').innerText()).includes('失败'));
    const runs=(await request('runs')).runs;assert.equal(runs.length,runnableCount+1);assert.ok(runs.every(job=>job.status==='succeeded'),JSON.stringify(runs.map(job=>({id:job.strategyId,status:job.status,error:job.error}))));
    const summaries=[];
    for(const spec of catalog.strategies.filter(row=>row.canRunBacktest)){
      const job=runs.find(job=>job.strategyId===spec.id);assert.ok(job,'缺少运行 '+spec.id);const report=await request('runs/'+job.runId+'/result');
      assert.ok(report.fills.length>0,spec.id+'没有实际成交');assert.equal(report.checks.cashLedger,true);assert.equal(report.checks.allSignalsBeforeFills,true);assert.equal(report.checks.realizedAndOpenPnl,true);
      summaries.push({id:spec.id,name:spec.name,runId:job.runId,start:report.actualRange.start,end:report.actualRange.end,observations:report.observations,fills:report.fills.length,signals:report.signals.length,strategyReturn:report.metrics.strategy_return,checks:report.checks,boundary:report.provenance.boundary});
      fs.writeFileSync(path.join(output,spec.id+'-report.json'),JSON.stringify(report,null,2));
    }
    const database=await request('database');assert.equal(database.runs,runnableCount+1);for(const row of summaries)assert.ok(database.strategyPool.some(item=>item.id===row.id&&item.runs>0));
    checks.push('真实worker批量执行'+runnableCount+'条策略，生成逐笔成交和每日净值，账户核验通过并自动写入独立结果库');
    await page.locator('#db-strategy').selectOption(POOL_STRATEGIES[2].id);assert.equal(await page.locator('#db-universe').inputValue(),'fixed_research');assert.ok((await page.locator('#db-strategy-adaptation').innerText()).includes('事后选样'));
    await page.locator('#db-strategy').selectOption('capital_follow_v0');assert.equal(await page.locator('#db-run').isDisabled(),true);assert.ok((await page.locator('#db-strategy-adaptation').innerText()).includes('暂跳过'));
    checks.push('固定名单试验明确展示事后选样；暂跳过策略保持禁用且显示具体原因');
    await page.locator('#db-strategy').selectOption(ohlcvStrategies[0]?.id||POOL_STRATEGIES[3].id);await page.locator('#db-strategy-adaptation').scrollIntoViewIfNeeded();await page.screenshot({path:path.join(output,'desktop-pool-strategies.png')});
    await page.setViewportSize({width:390,height:844});await page.locator('#db-strategy-adaptation').scrollIntoViewIfNeeded();await page.screenshot({path:path.join(output,'mobile-pool-strategies.png')});
    assert.deepEqual(errors,[]);const report={scope:'isolated_actual_source_execution',checks,errors,summaries};fs.writeFileSync(path.join(output,'validation.json'),JSON.stringify(report,null,2));console.log(JSON.stringify({checks,errors,summaries:summaries.map(({boundary,checks,...row})=>row),output},null,2));
  }finally{if(browser)await browser.close();await new Promise(resolve=>server.close(resolve));fs.rmSync(root,{recursive:true,force:true,maxRetries:3});}
})().catch(error=>{console.error(error);process.exitCode=1;});
