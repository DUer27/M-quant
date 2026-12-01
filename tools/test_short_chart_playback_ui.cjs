// 只读已有三银行结果，验证日期回放；不会提交回测任务或修改行情。
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const http=require('node:http');
const assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');

(async()=>{
  const assetRoot=path.resolve(__dirname,'..');
  const project=process.env.MQUANT_PROJECT_ROOT||assetRoot;
  const output=process.env.MQUANT_PLAYBACK_OUTPUT||path.join(assetRoot,'outputs/audits/short-chart-playback-20261201');
  fs.mkdirSync(output,{recursive:true});
  const platform='platform/quant-factor-platform';
  const read=relative=>fs.readFileSync(path.join(project,relative),'utf8').replace(/^\uFEFF/,'');
  const {runId}=JSON.parse(read('outputs/short-backtest/latest-run.json'));
  const job=JSON.parse(read(`outputs/short-backtest/runs/${runId}/job.json`));
  const report=JSON.parse(read(`outputs/short-backtest/runs/${runId}/result.json`));
  const reportBefore=JSON.stringify(report),checks=[],errors=[],writes=[];
  const index=fs.readFileSync(path.join(assetRoot,platform,'index.html'),'utf8');
  const section=index.match(/<section id="short-backtest-panel"[\s\S]*?<\/section>/)[0];
  const styles=[...index.matchAll(/<link[^>]+rel="stylesheet"[^>]*>/g)].map(m=>m[0]).join('\n');
  const {METRIC_DEFINITIONS}=await import(pathToFileURL(path.join(project,platform,'backtest/spec.mjs')));
  const html=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${styles}<title>三银行日期回放验收预览</title><style>body{margin:0;padding:20px}main{max-width:1100px;margin:auto;min-width:0}details>summary{padding:12px;cursor:pointer}#data-backtest-view{display:block}.active{display:block}@media(max-width:600px){body{padding:12px}}</style></head><body><main><div id="data-backtest-view" class="active"><details id="example"><summary>查看三银行引擎验证示例（历史结果回放预览）</summary>${section}</details></div></main><script type="module">import {mountShortBacktest} from '/assets/short-backtest.js';window.shortBacktest=mountShortBacktest();</script></body></html>`;
  const server=http.createServer((req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(req.method!=='GET'){writes.push({method:req.method,path:url.pathname});res.writeHead(405).end();return;}
    const api='/strategy-backtest-api/short/';
    if(url.pathname.startsWith(api)){
      const route=url.pathname.slice(api.length);
      const value=route==='spec'?{canRun:true,defaults:report.config,metricDefinitions:METRIC_DEFINITIONS,activeRunId:null,recentRuns:[job]}:route==='runs'?{runs:[job]}:route===`runs/${runId}`?job:route===`runs/${runId}/result`?report:null;
      res.writeHead(value?200:404,{'Content-Type':'application/json'}).end(JSON.stringify(value));return;
    }
    if(url.pathname==='/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(html);return;}
    for(const base of [assetRoot,project]){
      const root=path.resolve(base,platform),file=path.resolve(root,'.'+decodeURIComponent(url.pathname));
      if(!file.startsWith(root+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile())continue;
      const types={'.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2'};
      res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream','Cache-Control':'no-store'}).end(fs.readFileSync(file));return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url=`http://127.0.0.1:${server.address().port}`;
  const {chromium}=require(process.env.PLAYWRIGHT_MODULE||path.join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));
  const executablePath=process.env.BROWSER_EXECUTABLE||[chromium.executablePath(),'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p=>fs.existsSync(p));
  let browser;
  try{
    browser=await chromium.launch({headless:true,executablePath});
    const page=await browser.newPage({viewport:{width:1280,height:1050},acceptDownloads:true,reducedMotion:'no-preference'});
    page.on('pageerror',error=>errors.push(error.message));
    const root=page.locator('#short-backtest-panel'),field=name=>root.locator(`[data-sb="${name}"]`);
    const progress=()=>field('chart').getAttribute('data-playback-progress');
    const state=()=>field('playback').getAttribute('data-playback-state');
    const waitState=value=>page.waitForFunction(s=>document.querySelector('[data-sb=playback]').dataset.playbackState===s,value);
    await page.goto(url,{waitUntil:'networkidle'});
    await page.waitForFunction(()=>document.querySelector('[data-sb=results]').hidden===false);
    assert.equal(await progress(),'0.000');assert.equal(await state(),'waiting');
    await page.waitForTimeout(300);assert.equal(await progress(),'0.000');checks.push('折叠状态不预先播放或闪现完整折线');
    await page.locator('#example>summary').click();await field('chart').scrollIntoViewIfNeeded();
    await page.waitForFunction(()=>Number(document.querySelector('[data-sb=chart]').dataset.playbackProgress)>.25);
    assert.ok(Number(await progress())<report.series.length-1);
    assert.ok(Number(await field('chart').locator('clipPath rect').getAttribute('width'))<900);
    checks.push('自动逐日展开，游标及日期随曲线前进');
    await field('playback-toggle').click();await waitState('paused');const paused=await progress();
    await page.waitForTimeout(350);assert.equal(await progress(),paused);checks.push('暂停后位置保持不变');
    const middle=Math.floor((report.series.length-1)/2);
    await field('playback-seek').evaluate((element,value)=>{element.value=String(value);element.dispatchEvent(new Event('input',{bubbles:true}));},middle);
    assert.equal(await field('playback-date').innerText(),report.series[middle].date);assert.equal(await state(),'paused');
    await field('drawdown').click();assert.equal(await progress(),middle.toFixed(3));assert.match(await field('chart').locator('title').textContent(),/回撤/);assert.match(await field('playback-values').innerText(),/策略回撤/);
    await field('return').click();assert.equal(await progress(),middle.toFixed(3));checks.push('拖动日期准确，收益与回撤切换保留位置');
    await field('playback-speed').selectOption('2');await field('playback-toggle').click();await field('chart').scrollIntoViewIfNeeded();
    await page.waitForFunction(index=>Number(document.querySelector('[data-sb=chart]').dataset.playbackProgress)>index+.5,middle);
    await page.locator('#example').evaluate(element=>element.open=false);await waitState('waiting');const hidden=await progress();
    await page.waitForTimeout(350);assert.equal(await progress(),hidden);
    await page.locator('#example').evaluate(element=>element.open=true);await field('chart').scrollIntoViewIfNeeded();
    await page.waitForFunction(before=>Number(document.querySelector('[data-sb=chart]').dataset.playbackProgress)>Number(before)+.25,hidden);
    await field('playback-toggle').click();checks.push('折叠后暂停计时，展开后继续，调速可用');
    const downloadEvent=page.waitForEvent('download');await field('svg').click();
    const exported=path.join(output,'full-export.svg');await(await downloadEvent).saveAs(exported);
    const {createChartSvg}=await import(pathToFileURL(path.join(assetRoot,platform,'assets/data-backtest-io.js')));
    assert.equal(fs.readFileSync(exported,'utf8'),createChartSvg(report,'return'));checks.push('播放中导出仍是完整静态曲线');
    await field('playback-speed').selectOption('4');await field('playback-replay').click();await field('chart').scrollIntoViewIfNeeded();
    await waitState('complete');assert.equal(await field('playback-date').innerText(),report.series.at(-1).date);
    assert.equal(await field('playback-toggle').innerText(),'重播');checks.push('4倍速重播准确结束于最后日期');
    async function capture(name){
      await field('playback').evaluate(element=>element.scrollIntoView({block:'start'}));
      const a=await field('playback').boundingBox(),b=await field('chart').boundingBox();
      await page.screenshot({path:path.join(output,name),clip:{x:a.x,y:a.y,width:a.width,height:b.y+b.height-a.y}});
    }
    await field('playback-seek').evaluate((element,value)=>{element.value=String(value);element.dispatchEvent(new Event('input',{bubbles:true}));},middle);
    await capture('desktop.png');await page.setViewportSize({width:390,height:844});await capture('mobile.png');
    const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1);assert.equal(overflow,false);checks.push('桌面和手机布局无横向溢出');
    await field('capital').fill('950000');assert.equal(await field('results').getAttribute('hidden'),'');
    assert.equal(await field('chart').locator('svg').count(),0);assert.equal(await state(),'empty');assert.equal(await field('svg').isDisabled(),true);
    await field('history').selectOption(runId);await page.waitForFunction(()=>document.querySelector('[data-sb=results]').hidden===false);
    assert.equal(await field('meta').innerText().then(t=>t.includes(runId)),true);checks.push('参数变化取消旧动画，恢复历史记录重新初始化回放');
    const reduced=await browser.newPage({viewport:{width:1280,height:1050},reducedMotion:'reduce'});
    reduced.on('pageerror',error=>errors.push(error.message));await reduced.goto(url,{waitUntil:'networkidle'});
    await reduced.waitForFunction(()=>document.querySelector('[data-sb=results]').hidden===false);
    assert.equal(await reduced.locator('[data-sb=chart]').getAttribute('data-playback-index'),String(report.series.length-1));
    assert.equal(await reduced.locator('[data-sb=playback]').getAttribute('data-playback-state'),'complete');await reduced.close();checks.push('尊重系统减少动态效果设置');
    assert.equal(JSON.stringify(report),reportBefore);assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
    checks.push('只读原结果，无回测任务提交，数据与指标保持不变，无脚本错误');
    const result={ok:true,checkedAt:new Date().toISOString(),runId,checks,errors,writes};
    fs.writeFileSync(path.join(output,'validation.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
  }finally{if(browser)await browser.close();await new Promise(resolve=>server.close(resolve));}
})().catch(error=>{console.error(error);process.exitCode=1;});
