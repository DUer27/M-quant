// 隔离HTTP与内存任务状态验收。年度输入仅为合成样例，不写正式账户、结果库或任务目录。
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto'),{pathToFileURL}=require('node:url');
(async()=>{
  const project=path.resolve(__dirname,'..'),platform=path.join(project,'platform/quant-factor-platform');
  const output=path.join(project,'outputs/audits/daily-backtest-chart-20261212');fs.mkdirSync(output,{recursive:true});
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'mquant-daily-chart-ui-'));
  const load=file=>import(pathToFileURL(path.join(platform,file)).href);
  const {writeLongSnapshotFixture}=await load('tests/fixtures/long-snapshot-fixture.mjs');
  const {openLongDataset}=await load('backtest/long-data.mjs'),{runLongBacktest}=await load('backtest/long-engine.mjs');
  const {readShortSnapshot}=await load('backtest/short-data.mjs'),{runShortBacktest}=await load('backtest/short-engine.mjs');
  const {createRunPreview}=await load('backtest/run-preview.mjs');
  writeLongSnapshotFixture(temp);const dataset=openLongDataset(temp),frames=[];
  const initialId=randomUUID(),collector=createRunPreview({runId:initialId});let coreReport;
  try{coreReport=await runLongBacktest(dataset.store,{period:{start:'2023-01-02',end:'2023-01-10'}},
    {runId:initialId,snapshotId:dataset.manifest.snapshotId},progress=>{collector.receive(progress);if(progress.day)frames.push(collector.attach({status:'running'}).preview);});
  }finally{dataset.close();}
  const shortSource=readShortSnapshot(project),shortFrames=[],shortCollector=createRunPreview({runId:randomUUID()});
  const shortReport=runShortBacktest(shortSource.snapshot,{}, {runId:randomUUID(),snapshotId:shortSource.manifest.snapshotId},progress=>{
    shortCollector.receive(progress);if(progress.day)shortFrames.push(shortCollector.attach({status:'running'}).preview);
  });
  const scenarios={core:{report:coreReport,frames},short:{report:shortReport,frames:shortFrames}};
  for(const target of Object.values(scenarios))Object.assign(target,{status:'none',cursor:0,runId:null,starts:0});
  const checks=[],errors=[],requests=[];
  const index=fs.readFileSync(path.join(platform,'index.html'),'utf8');
  const styles=[...index.matchAll(/<link[^>]+rel="stylesheet"[^>]*>/g)].map(match=>match[0]).join('');
  const chart=index.match(/<section class="panel db-chart-panel"[\s\S]*?<\/section>/)[0];
  const primary=index.match(/<section id="db-primary-metrics"[\s\S]*?<\/section>/)[0];
  const shortPanel=index.match(/<section id="short-backtest-panel"[\s\S]*?<\/section>/)[0];
  const html=`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${styles}<style>body{padding:16px;margin:0}main{max-width:1100px;margin:auto;min-width:0}#data-backtest-view{display:block!important}section{min-width:0}[hidden]{display:none!important}#core-harness{display:grid;gap:12px}#core-harness form{display:flex;gap:12px;flex-wrap:wrap}</style><main id="data-backtest-view" class="active"><h1>逐日状态界面验收 · 年度为合成数据</h1><section id="core-harness"><form id="db-form"><fieldset id="db-fields"><label>初始资金<input id="db-capital" type="number" value="1000000"></label></fieldset></form><div><button id="db-run">运行所选策略</button><button id="db-cancel">取消</button></div><select id="db-history"></select><div class="db-result-save"><button id="db-save-result" disabled>保存回测结果</button><button id="db-compare-result" disabled>按此区间对比</button><span id="db-save-status"></span></div>${primary}<div id="db-secondary-metrics"></div>${chart}<div id="db-detail-table" hidden></div><p id="db-detail-empty">等待完整明细</p><button id="db-export-metrics" disabled>指标</button><button id="db-export-report" disabled>JSON</button><button id="db-export-trades" disabled>成交</button><dialog id="db-log-dialog"><p class="db-log-empty">暂无日志</p></dialog></section>${shortPanel}</main><script type="module">import {mountCoreBacktest} from '/assets/core-backtest.js';import {mountShortBacktest} from '/assets/short-backtest.js';import {METRIC_DEFINITIONS} from '/backtest/spec.mjs';const data=await(await fetch('/test-fixture')).json(),root=document.querySelector('#core-harness'),field=id=>root.querySelector('#db-'+id);const strategy={id:data.strategy.id,name:data.strategy.name,canRunBacktest:true,defaultConfig:data.config};const request=async(route,options={})=>{const response=await fetch('/test-core/'+route,{...options,headers:{'Content-Type':'application/json',...options.headers}}),body=await response.json();if(!response.ok)throw Error(body.error);return body;};const controller=mountCoreBacktest({root,field,request,message:message=>{window.latestMessage=message;},readForm:()=>({...structuredClone(data.config),account:{...data.config.account,initialCash:field('capital').valueAsNumber}}),setForm:config=>{field('capital').value=config.account.initialCash;},getState:()=>({spec:{metrics:METRIC_DEFINITIONS},catalog:[strategy]})});controller.updateAvailability(strategy);field('form').addEventListener('input',()=>controller.invalidate());await controller.refresh();mountShortBacktest();window.ready=true;</script></html>`;
  function job(state){
    const frame=state.cursor?state.frames[state.cursor-1]:null;
    return {runId:state.runId,status:state.status,strategyId:state.report.strategy.id,createdAt:'2026-12-12T01:00:00Z',config:state.report.config,
      progress:{phase:'running',processed:frame?.observations||0,total:state.report.observations,date:frame?.asOf},
      ...(state.status==='running'&&frame?{preview:{...frame,runId:state.runId}}:{}),...(state.status==='failed'?{error:'合成运行异常'}:{})};
  }
  const server=http.createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost'),send=(data,status=200)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
    let body='';for await(const chunk of req)body+=chunk;
    if(url.pathname==='/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(html);return;}
    if(url.pathname==='/test-fixture')return send(coreReport);
    if(url.pathname==='/test-control'){const command=JSON.parse(body),state=scenarios[command.target];if(command.day)state.cursor=command.day;if(command.status)state.status=command.status;return send(job(state));}
    const match=url.pathname.match(/^\/(test-core|strategy-backtest-api\/short)\/(.*)$/);
    if(match){
      const state=scenarios[match[1]==='test-core'?'core':'short'],route=match[2];requests.push({method:req.method,route,target:match[1]});
      if(route==='execution-status')return send({activeRunId:null,recentRuns:[]});
      if(route==='batches')return send({batches:[]});
      if(route==='spec')return send({canRun:true,defaults:shortReport.config,recentRuns:[],metricDefinitions:[],strategy:shortReport.strategy});
      if(route==='runs'&&req.method==='POST'){state.status='running';state.cursor=1;state.runId=randomUUID();state.starts++;return send(job(state),202);}
      if(route==='runs')return send({runs:state.status==='none'?[]:[job(state)]});
      if(route===`runs/${state.runId}/cancel`){state.status='cancelled';return send(job(state));}
      if(route===`runs/${state.runId}`)return send(job(state));
      if(route===`runs/${state.runId}/summary`||route===`runs/${state.runId}/result`)return send({...state.report,runId:state.runId});
      return send({error:'未预期的测试请求 '+route},404);
    }
    const file=path.resolve(platform,'.'+url.pathname);
    if(file.startsWith(platform+path.sep)&&fs.existsSync(file)&&fs.statSync(file).isFile()){res.writeHead(200,{'Content-Type':/\.m?js$/.test(file)?'text/javascript':file.endsWith('.css')?'text/css':'application/octet-stream'}).end(fs.readFileSync(file));return;}
    res.writeHead(404).end();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+server.address().port;
  const {chromium}=require(process.env.PLAYWRIGHT_MODULE||path.join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));
  let browser;
  try{
    browser=await chromium.launch({headless:true,channel:'msedge'});const page=await browser.newPage({viewport:{width:1280,height:1000},reducedMotion:'no-preference'});page.setDefaultTimeout(15000);page.on('pageerror',error=>errors.push(error.message));
    await page.goto(base,{waitUntil:'networkidle'});await page.waitForFunction(()=>window.ready);
    const core=page.locator('#core-harness'),live=core.locator('#db-chart'),cp=name=>core.locator(`[data-playback="${name}"]`);
    const control=async command=>{const response=await page.request.post(base+'/test-control',{data:command});assert.equal(response.ok(),true);};
    const waitIndex=async index=>page.waitForFunction(index=>document.querySelector('#db-chart').dataset.playbackIndex===String(index),index);
    await core.locator('#db-run').click();await waitIndex(1);assert.equal(await live.getAttribute('data-chart-phase'),'live');
    assert.equal(await live.locator('polyline').first().getAttribute('points').then(value=>value.trim().split(/\s+/).length),2);
    assert.equal((await live.locator('svg').textContent()).includes(coreReport.series.at(-1).date),false);
    assert.match(await cp('status').innerText(),/非最终结果/);assert.match(await cp('values').innerText(),/总资产.*现金.*当日成交/);
    assert.equal(await core.locator('#db-export-report').isDisabled(),true);assert.equal(await core.locator('#db-save-result').isDisabled(),true);
    assert.deepEqual(await core.locator('#db-primary-metrics strong').allTextContents(),['--','--','--','--']);checks.push('完成首个交易日即显示真实日终预览，完整指标和保存导出仍关闭');
    await control({target:'core',day:2});await waitIndex(2);assert.equal(await cp('date').innerText(),coreReport.series[2].date);
    for(const name of ['seek','toggle','replay','speed'])assert.equal(await cp(name).isDisabled(),true);
    assert.equal(await cp('seek').getAttribute('max'),String(coreReport.observations));assert.equal(await cp('seek').inputValue(),'2');
    const bar=await cp('seek').boundingBox();await page.mouse.move(bar.x+bar.width*.7,bar.y+bar.height/2);await page.mouse.down();await page.mouse.move(bar.x+2,bar.y+bar.height/2,{steps:8});await page.mouse.up();
    assert.equal(await live.getAttribute('data-playback-index'),'2');assert.equal(await cp('seek').inputValue(),'2');
    await cp('seek').evaluate(el=>{el.value='0';el.dispatchEvent(new Event('input',{bubbles:true}));});
    assert.equal(await live.getAttribute('data-playback-index'),'2');assert.equal(await cp('seek').inputValue(),'2');checks.push('逐日生成时进度条只读，真实鼠标拖动及输入事件均不能改变图表，播放重播与速度同步锁定');
    await core.locator('[data-db-chart=drawdown]').click();assert.match(await live.locator('title').textContent(),/回撤/);assert.equal(await cp('date').innerText(),coreReport.series[2].date);
    await control({target:'core',day:1});await page.waitForTimeout(1200);assert.equal(await live.getAttribute('data-playback-index'),'2');checks.push('逐日追加、收益回撤切换和迟到响应保持正确日期，不回退到旧状态');
    await core.locator('#db-cancel').click();await live.waitFor({state:'hidden'});assert.equal(await core.locator('.db-playback').isHidden(),true);checks.push('取消立即清除阶段曲线');
    await core.locator('#db-run').click();await waitIndex(1);await control({target:'core',status:'failed'});await page.waitForFunction(()=>document.querySelector('#db-chart').hidden);assert.equal(await core.locator('#db-export-report').isDisabled(),true);checks.push('新任务隔离旧曲线，失败不发布阶段收益或导出');
    await core.locator('#db-run').click();await waitIndex(1);await control({target:'core',status:'succeeded'});await page.waitForFunction(()=>document.querySelector('#db-chart').dataset.chartPhase==='complete');
    assert.equal(await live.getAttribute('data-playback-index'),String(coreReport.series.length-1));assert.equal(await core.locator('#db-export-report').isEnabled(),true);
    await cp('seek').evaluate(el=>{el.value='1';el.dispatchEvent(new Event('input',{bubbles:true}));});assert.equal(await live.locator('polyline').first().getAttribute('points').then(value=>value.trim().split(/\s+/).length),2);
    assert.equal((await live.locator('svg').textContent()).includes(coreReport.series.at(-1).date),false);checks.push('完成后无缝切换正式结果，历史日期按当天重建曲线和坐标，不预画未来');
    const short=page.locator('#short-backtest-panel');await short.locator('[data-sb=run]').click();await page.waitForFunction(()=>document.querySelector('[data-sb=chart]').dataset.chartPhase==='live');
    assert.match(await short.locator('[data-sb=meta]').innerText(),/运行中/);assert.equal(await short.locator('[data-sb=json]').isDisabled(),true);
    assert.equal(await short.locator('[data-sb=strategy_return]').innerText(),'--');await short.locator('[data-sb=cancel]').click();await short.locator('[data-sb=results]').waitFor({state:'hidden'});checks.push('三银行示例共用逐日模式，阶段状态不泄漏旧指标，取消后清除');
    await core.locator('#db-run').click();await waitIndex(1);await control({target:'core',day:3});await waitIndex(3);await core.locator('[data-db-chart=return]').click();
    await core.locator('.db-chart-panel').screenshot({path:path.join(output,'daily-live-desktop.png')});
    await page.setViewportSize({width:390,height:844});await live.scrollIntoViewIfNeeded();await page.waitForFunction(()=>document.querySelector('#db-chart svg').getAttribute('viewBox')==='0 0 460 330');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);await core.locator('.db-chart-panel').screenshot({path:path.join(output,'daily-live-mobile.png')});checks.push('桌面与390px手机端日期、阶段标记和账户状态可读且无横向溢出');
    assert.deepEqual(errors,[]);assert.equal(requests.some(item=>/database\/save|export/.test(item.route)),false);checks.push('无页面脚本错误、无自动保存或导出请求');
    const receipt={schema:'daily-backtest-chart-ui.v1',scope:'isolated_http_and_synthetic_annual_data',checks,errors,coreRuns:scenarios.core.starts,shortRuns:scenarios.short.starts};
    fs.writeFileSync(path.join(output,'validation.json'),JSON.stringify(receipt,null,2)+'\n');console.log(JSON.stringify(receipt,null,2));
  }finally{if(browser)await browser.close();await new Promise(resolve=>server.close(resolve));fs.rmSync(temp,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
