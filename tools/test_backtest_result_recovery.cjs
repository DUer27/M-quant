const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict'),os=require('node:os');
const {pathToFileURL}=require('node:url');
const {createHash}=require('node:crypto');
const {chromium}=require(path.join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));

(async()=>{
  const root=path.resolve(__dirname,'..'),platform=path.join(root,'platform/quant-factor-platform');
  const file=process.env.MQUANT_RESULT_FIXTURE;
  if(!file)throw Error('请通过 MQUANT_RESULT_FIXTURE 指定已有的真实回测报告；此测试不重算或下载行情');
  const bytes=fs.readFileSync(file),before=createHash('sha256').update(bytes).digest('hex');
  const report=JSON.parse(bytes),{createReportView}=await import(pathToFileURL(path.join(platform,'backtest/report-view.mjs')));
  const summary=createReportView(report),payload=JSON.stringify(summary),checks=[],requests=[],errors=[];
  assert.equal(report.observations,727);assert.equal(report.series.length,728);
  assert.deepEqual(summary.metrics,report.metrics);assert.deepEqual(summary.series,report.series);assert.deepEqual(summary.yearly,report.yearly);
  const markup=fs.readFileSync(path.join(platform,'index.html'),'utf8');
  assert.ok(!markup.includes('id="annual-backtest-panel"'));
  assert.ok(!markup.includes('id="db-annual-backtest"'));
  const fragment=markup.slice(markup.indexOf('          <h3>项目原策略回测</h3>'),markup.indexOf('        <div id="position-stress-view"'));
  const controls={core:{mode:'ok',started:false,reads:0}};
  const job=engine=>({runId:report.runId,strategyId:report.strategy.id,config:report.config,createdAt:report.createdAt,
    status:controls[engine].reads<2?'running':'succeeded',progress:{phase:'saving',processed:727,total:727,date:'2025-12-31'}});
  const json=(res,value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
  const harness=`import {mountCoreBacktest} from '/assets/core-backtest.js';
    const root=document.querySelector('#data-backtest-view'),field=id=>root.querySelector('#db-'+id);
    const config=${JSON.stringify(report.config)},strategy={id:config.strategy.id,name:'已有真实报告展示测试',canRunBacktest:true};
    field('fields').disabled=false;field('strategy').innerHTML='<option value="'+strategy.id+'">'+strategy.name+'</option>';
    for(const input of field('form').querySelectorAll('[required]'))input.required=false;
    const request=async(route,options={})=>{const r=await fetch('/strategy-backtest-api/'+route,options);const data=await r.json();if(!r.ok)throw Object.assign(Error(data.error),{status:r.status});return data;};
    const core=mountCoreBacktest({root,field,request,readForm:()=>config,setForm:()=>{},getState:()=>({catalog:[strategy],spec:{metrics:[]}}),message:(text,tone)=>{field('message').textContent=text;field('message').dataset.tone=tone||'';}});
    core.updateAvailability(strategy);window.coreReady=true;`;
  const server=http.createServer(async(req,res)=>{
    try{
      const route=new URL(req.url,'http://localhost').pathname;
      if(route==='/strategy-backtest-api/annual/spec')return json(res,{canSubmit:true,runs:[],preparation:{running:false}});
      if(route.startsWith('/strategy-backtest-api/database/'))return json(res,{error:'测试不写数据库'},404);
      const match=route.match(/^\/strategy-backtest-api\/(annual\/)?runs(?:\/([a-f0-9-]+)(?:\/(summary|result|export))?)?$/);
      if(match){
        const engine=match[1]?'annual':'core',state=controls[engine];requests.push({engine,method:req.method,route});
        if(req.method==='POST'){for await(const chunk of req){}state.started=true;state.reads=0;return json(res,{...job(engine),status:'running'});}
        if(!match[2])return json(res,{runs:state.started?[{...job(engine),status:'succeeded'}]:[]});
        if(!match[3]){state.reads++;if(state.mode==='status-error')return json(res,{error:'测试：暂时断网'},503);return json(res,job(engine));}
        if(match[3]==='summary'){
          if(state.mode==='result-error')return json(res,{error:'测试：报告读取失败'},503);
          if(state.mode==='render-error')return json(res,{...summary,metrics:null});
          res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});return res.end(payload);
        }
        if(match[3]==='export'){res.writeHead(200,{'Content-Type':'application/json','Content-Disposition':'attachment; filename="complete.json"'});return fs.createReadStream(file).pipe(res);}
        throw Error('展示流程不允许请求整份 /result 报告');
      }
      if(route==='/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/assets/styles.css"><link rel="stylesheet" href="/assets/data-backtest.css"><main><div id="data-backtest-view" class="view db-page active">${fragment}</main><script type="module" src="/harness.js"></script>`);}
      if(route==='/harness.js'){res.writeHead(200,{'Content-Type':'text/javascript'});return res.end(harness);}
      const target=path.resolve(platform,'.'+route);
      if(!target.startsWith(platform+path.sep)||!fs.existsSync(target)||!fs.statSync(target).isFile())return json(res,{error:'不存在的测试资源'},404);
      res.writeHead(200,{'Content-Type':route.endsWith('.css')?'text/css':'text/javascript'});res.end(fs.readFileSync(target));
    }catch(error){json(res,{error:error.message},500);}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const output=path.join(root,'outputs/audits/annual-result-fix-20261205');fs.mkdirSync(output,{recursive:true});
  let browser;
  try{
    browser=await chromium.launch({headless:true,channel:'msedge'});
    const page=await browser.newPage({viewport:{width:1365,height:1000},acceptDownloads:true});page.setDefaultTimeout(12000);
    page.on('pageerror',error=>errors.push(error.message));
    const cf=name=>page.locator('#db-'+name);
    await page.goto('http://127.0.0.1:'+server.address().port);await page.waitForFunction(()=>window.coreReady);
    controls.core.mode='result-error';await cf('run').click();await cf('message').filter({hasText:'已停止自动重试'}).waitFor();
    const coreCount=requests.filter(r=>r.engine==='core').length;await page.waitForTimeout(2200);assert.equal(requests.filter(r=>r.engine==='core').length,coreCount);
    controls.core.mode='ok';await cf('retry-result').click();await cf('run-status').filter({hasText:/^已完成 ·/}).waitFor();
    assert.equal(requests.filter(r=>r.engine==='core'&&r.method==='POST').length,1);
    assert.match(await cf('run-status').innerText(),new RegExp(String(report.fills.length)+'笔成交'));
    assert.ok(await page.locator('.db-execution-log p').count()<=101);
    await page.locator('[data-db-detail="trades"]').click();assert.match(await cf('detail-table').innerText(),/显示最近200笔/);
    checks.push('原策略页面只渲染100条日志和200笔预览，明确总数；报告失败恢复不重复执行');

    controls.core.mode='status-error';await cf('run').click();await cf('message').filter({hasText:'连续3次读取失败'}).waitFor();
    assert.equal(controls.core.reads,3);await page.waitForTimeout(2200);assert.equal(controls.core.reads,3);
    controls.core.mode='ok';await cf('retry-status').click();await cf('run-status').filter({hasText:/^已完成 ·/}).waitFor();
    checks.push('状态接口连续失败三次后停止；恢复查询能读取已完成报告');

    const downloadPromise=page.waitForEvent('download');await cf('export-report').click();const download=await downloadPromise;
    assert.equal(createHash('sha256').update(fs.readFileSync(await download.path())).digest('hex'),before);
    checks.push('原项目完整报告导出与原文件SHA-256一致');
    assert.equal(await cf('chart').getAttribute('data-playback-index'),'727');
    await page.screenshot({path:path.join(output,'project-desktop.png'),fullPage:true});
    await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    await page.screenshot({path:path.join(output,'project-mobile.png'),fullPage:true});
    controls.core.mode='render-error';await cf('run').click();await cf('message').filter({hasText:'报告读取或展示失败'}).waitFor();
    assert.equal(await cf('chart').isHidden(),true);assert.equal(await cf('export-report').isDisabled(),true);
    controls.core.mode='ok';await cf('retry-result').click();await cf('run-status').filter({hasText:/^已完成 ·/}).waitFor();
    checks.push('原项目页面渲染失败也停止并可恢复，不显示半份报告');
    assert.deepEqual(errors,[]);
    assert.ok(!requests.some(r=>r.route.endsWith('/result')));
    assert.equal(createHash('sha256').update(fs.readFileSync(file)).digest('hex'),before);
    const result={scope:'existing_727_session_report_and_isolated_http_ui_not_server_deployment',checks,originalBytes:bytes.length,summaryBytes:Buffer.byteLength(payload),observations:report.observations,curvePoints:report.series.length,metricsIdentical:true,originalReportUnchanged:true,errors};
    fs.writeFileSync(path.join(output,'validation.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
  }finally{if(browser)await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
})().catch(error=>{console.error(error);process.exitCode=1;});
