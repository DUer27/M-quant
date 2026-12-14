// 完全拦截浏览器请求，只用临时合成SQLite和实际项目接口；不访问服务器或行情供应商。
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {Readable,Writable}=require('node:stream');
const {pathToFileURL}=require('node:url');
const {chromium}=require(path.join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));

(async()=>{
  const project=path.resolve(__dirname,'..'),platform=path.join(project,'platform/quant-factor-platform');
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mquant-project-range-ui-'));
  const {writeLongSnapshotFixture}=await import(pathToFileURL(path.join(platform,'tests/fixtures/long-snapshot-fixture.mjs')));
  const {createStrategyBacktestService}=await import(pathToFileURL(path.join(platform,'backtest/service.mjs')));
  const fixture=writeLongSnapshotFixture(temporary),requests=[],errors=[],checks=[],controls={failSummary:true};
  const handler=createStrategyBacktestService({projectRoot:temporary,getLiveStrategies:()=>[{id:'capital_follow_v0',name:'运行时异常验收策略'}],getDefinitions:()=>[],
    sendJson:(res,value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));},
    readJsonBody:async req=>{let body='';for await(const part of req)body+=part;return JSON.parse(body||'{}');}});
  async function invoke(method,url,body){
    const req=Readable.from(body?[body]:[]);req.method=method;req.url=url;req.headers={host:'mquant.test',origin:'http://mquant.test'};
    let status=200,headers={};const parts=[];
    const res=new Writable({write(chunk,encoding,done){parts.push(Buffer.from(chunk));done();}});
    res.writeHead=(code,value)=>{status=code;headers=value||{};res.headersSent=true;return res;};
    const finished=new Promise(resolve=>res.on('finish',resolve));
    await handler(req,res,new URL(url,'http://mquant.test').pathname);await finished;
    return {status,headers,body:Buffer.concat(parts)};
  }
  const markup=fs.readFileSync(path.join(platform,'index.html'),'utf8');
  assert.ok(!markup.includes('id="db-annual-backtest"'));assert.ok(!markup.includes('annual-backtest-loader.js'));
  const section=markup.indexOf('<div id="data-backtest-view"'),fragment=markup.slice(markup.indexOf('>',section)+1,markup.indexOf('        <div id="position-stress-view"'));
  const html=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/assets/styles.css"><link rel="stylesheet" href="/assets/data-backtest.css"></head><body><main><div id="data-backtest-view" class="view db-page active">${fragment}</main><script type="module" src="/assets/data-backtest.js"></script></body></html>`;
  const output=process.env.MQUANT_UI_OUTPUT||path.join(project,'outputs/audits/project-backtest-range-20261205');fs.mkdirSync(output,{recursive:true});
  let browser;
  try{
    browser=await chromium.launch({headless:true,channel:'msedge'});
    const page=await browser.newPage({viewport:{width:1440,height:1000},acceptDownloads:true});page.setDefaultTimeout(15000);
    page.on('pageerror',error=>errors.push(error.message));
    await page.route('**/*',async route=>{
      const request=route.request(),url=new URL(request.url());
      if(url.origin!=='http://mquant.test')throw Error('禁止外部网络请求：'+url.origin);
      if(url.pathname==='/')return route.fulfill({status:200,contentType:'text/html; charset=utf-8',body:html});
      if(url.pathname.startsWith('/strategy-backtest-api/')){
        const item={method:request.method(),path:url.pathname,body:request.postData()?JSON.parse(request.postData()):null};requests.push(item);
        if(controls.failSummary&&url.pathname.endsWith('/summary'))return route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'合成验收：结果读取暂时失败'})});
        const result=await invoke(request.method(),url.pathname+url.search,request.postData());return route.fulfill(result);
      }
      const file=path.resolve(platform,'.'+url.pathname);
      if(!file.startsWith(platform+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile())return route.fulfill({status:404,body:'test resource missing'});
      return route.fulfill({status:200,contentType:file.endsWith('.css')?'text/css':'text/javascript',body:fs.readFileSync(file)});
    });
    await page.goto('http://mquant.test/');
    const f=id=>page.locator('#db-'+id);
    await page.waitForFunction(()=>!document.querySelector('#db-fields').disabled&&document.querySelector('#db-strategy').options.length>1);
    assert.equal(await f('start').inputValue(),'2023-01-01');assert.equal(await f('end').inputValue(),'2025-12-31');assert.equal(await f('universe').inputValue(),'all_a');
    assert.equal(await page.locator('#db-form').count(),1);assert.equal(await page.locator('[data-annual]').count(),0);
    checks.push('只有原项目回测表单，原开始/结束日期直接可选2023—2025，无年度折叠区或独立按钮');
    const beforeUnsupported=fs.readdirSync(temporary,{recursive:true}).map(String).sort();
    await f('strategy').selectOption('capital_follow_v0');assert.equal(await f('run').isDisabled(),false);
    assert.equal(await f('start').inputValue(),'2023-01-01');assert.equal(await f('end').inputValue(),'2025-12-31');
    assert.doesNotMatch(await f('strategy-adaptation').innerText(),/暂缓|缺少历史|尚未适配/);
    await f('run').click();await f('message').filter({hasText:'HISTORICAL_CAPITAL_FLOW_REQUIRED'}).waitFor();
    assert.match(await f('message').innerText(),/core-service\.mjs:\d+/);
    assert.deepEqual(fs.readdirSync(temporary,{recursive:true}).map(String).sort(),beforeUnsupported);
    await f('strategy').selectOption('core_volume_price_trend_v1');
    checks.push('未预验收策略可直接运行，真实接口当场返回错误码与代码行号，不创建失败档案；切换策略保留三年日期');
    async function run(start,end){
      await f('start').fill(start);await f('end').fill(end);await f('run').click();
      if(controls.failSummary){
        await f('message').filter({hasText:'已停止自动重试'}).waitFor();
        const count=requests.filter(row=>row.path.endsWith('/summary')).length;await page.waitForTimeout(1100);
        assert.equal(requests.filter(row=>row.path.endsWith('/summary')).length,count);
        controls.failSummary=false;await f('retry-result').click();
      }
      await f('run-status').filter({hasText:/^已完成 ·/}).waitFor();
      const posted=requests.filter(row=>row.method==='POST'&&row.path==='/strategy-backtest-api/runs').at(-1);
      assert.deepEqual(posted.body.period,{start,end,endPolicy:'explicit'});assert.equal(posted.body.universe.minListedTradingDays,126);
      const days=fixture.calendar.filter(date=>date>=start&&date<=end);
      assert.match(await f('actual-range').innerText(),new RegExp(days[0]+'—'+days.at(-1)));
      assert.match(await f('actual-range').innerText(),new RegExp(days.length+'交易日'));
      assert.equal(await f('chart').getAttribute('data-playback-index'),String(days.length));
      assert.equal(await f('chart').locator('svg').count(),1);assert.equal(await page.locator('#db-primary-metrics strong').count(),4);
      return days;
    }
    await run('2023-07-15','2024-02-09');assert.equal(await f('detail-table').locator('tbody tr').count(),2);
    checks.push('原运行按钮提交跨年任意区间，真实worker计算后在原四指标/曲线/年度明细显示；读取失败可恢复而不重跑');
    await run('2024-06-18','2024-06-18');assert.equal(await f('detail-table').locator('tbody tr').count(),1);
    checks.push('原表单可运行单个交易日，不要求完整自然年');
    await run('2023-01-01','2025-12-31');assert.equal(await f('detail-table').locator('tbody tr').count(),3);
    checks.push('同一入口可运行完整三年，727日卡顿修复和完整曲线展示机制保留（此处日历为合成样例）');
    await f('save-result').click();await f('save-status').filter({hasText:'已保存'}).waitFor();
    assert.equal(requests.findLast(row=>row.path.endsWith('/database/save')).body.engine,'annual');
    assert.equal(requests.filter(row=>row.method==='POST'&&row.path==='/strategy-backtest-api/runs').length,4);
    assert.ok(!requests.some(row=>row.path.startsWith('/strategy-backtest-api/annual/')));
    checks.push('任务记录、保存归档沿用原区域，归档类别正确；前端不再请求独立年度接口');
    await page.screenshot({path:path.join(output,'original-form-desktop.png'),fullPage:true});
    await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    await page.screenshot({path:path.join(output,'original-form-mobile.png'),fullPage:true});
    await page.setViewportSize({width:1440,height:1000});const beforeBatch=requests.length;
    await f('run-all').click();
    await page.waitForFunction(()=>document.querySelector('#db-batch-status')?.textContent.includes('服务器继续运行'));
    const created=requests.slice(beforeBatch).find(row=>row.method==='POST'&&row.path==='/strategy-backtest-api/batches');
    assert.equal(created.body.strategyIds.length,await f('strategy').locator('option').count());
    assert.equal(created.body.config.period.start,'2023-01-01');assert.equal(created.body.config.period.end,'2025-12-31');
    // 真正刷新页面；后续策略继续由服务端队列提交，浏览器不再逐个POST runs。
    await page.reload();await f('batch-status').filter({hasText:'已结束，含未成功项'}).waitFor({timeout:60000});
    assert.equal(requests.slice(beforeBatch).filter(row=>row.method==='POST'&&row.path==='/strategy-backtest-api/runs').length,0);
    const batches=JSON.parse((await invoke('GET','/strategy-backtest-api/batches')).body).batches,batch=batches[0];
    assert.equal(batch.mode,'parallel');assert.equal(batch.concurrency,batch.items.length);
    assert.match(await f('batch-status').innerText(),/并行批量任务.*并发上限/);
    assert.equal(batch.items.length,created.body.strategyIds.length);assert.equal(batch.items[0].strategyId,'capital_follow_v0');
    assert.ok(batch.items.every(row=>row.config.period.start==='2023-01-01'&&row.config.period.end==='2025-12-31'));
    assert.match(await f('batch-status').innerText(),/运行时异常验收策略.*HISTORICAL_CAPITAL_FLOW_REQUIRED/);assert.match(await f('batch-status').innerText(),/核心量价.*已完成并归档/);
    checks.push('原批量按钮一次提交全部策略；刷新页面后服务端仍接续，首条抛错后核心策略仍成功，所有请求保留三年区间（仅合成数据）');
    await page.screenshot({path:path.join(output,'durable-batch-desktop.png'),fullPage:true});
    await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    await page.screenshot({path:path.join(output,'durable-batch-mobile.png'),fullPage:true});
    assert.deepEqual(errors,[]);
    const result={scope:'offline_intercepted_ui_actual_api_worker_synthetic_data_only',checks,errors,posts:requests.filter(row=>row.method==='POST'&&row.path==='/strategy-backtest-api/runs').length,externalNetwork:false};
    fs.writeFileSync(path.join(output,'validation.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
  }finally{if(browser)await browser.close();fs.rmSync(temporary,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
