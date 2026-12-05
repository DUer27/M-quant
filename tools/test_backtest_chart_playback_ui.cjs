// 只读已保存的核心/三银行结果。年度曲线仅为内存合成UI样例，不写入真实回测目录。
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
(async()=>{
  const project=path.resolve(__dirname,'..'),platform=path.join(project,'platform/quant-factor-platform');
  const output=path.join(project,'outputs/audits/backtest-chart-playback-20261201');fs.mkdirSync(output,{recursive:true});
  const json=file=>JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
  const saved=(folder,strategyId)=>{
    const directory=path.join(process.env.MQUANT_REPORT_ROOT||project,'outputs',folder);let {runId}=json(path.join(directory,'latest-run.json'));
    if(strategyId){
      const jobs=fs.readdirSync(path.join(directory,'runs')).filter(id=>fs.existsSync(path.join(directory,'runs',id,'job.json'))).map(id=>json(path.join(directory,'runs',id,'job.json'))).filter(job=>job.status==='succeeded'&&job.strategyId===strategyId).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
      if(!jobs.length)throw Error('缺少指定策略的已保存报告：'+strategyId);runId=jobs[0].runId;
    }
    return {job:json(path.join(directory,'runs',runId,'job.json')),report:json(path.join(directory,'runs',runId,'result.json'))};
  };
  const core=saved('core-backtest','core_volume_price_trend_v1'),short=saved('short-backtest');
  const sourceBefore=JSON.stringify({core,short}),checks=[],errors=[],posts=[];
  const index=fs.readFileSync(path.join(platform,'index.html'),'utf8');
  const styles=[...index.matchAll(/<link[^>]+rel="stylesheet"[^>]*>/g)].map(m=>m[0]).join('\n');

  const shortPanel=index.match(/<section id="short-backtest-panel"[\s\S]*?<\/section>/)[0];
  const coreChart=index.match(/<section class="panel db-chart-panel"[\s\S]*?<\/section>/)[0];
  const html=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${styles}<title>项目及年度回放验收</title><style>body{padding:16px;margin:0}main{max-width:1100px;margin:auto;min-width:0}#data-backtest-view{display:block!important}section{min-width:0}#core-harness{display:grid;gap:12px}#core-harness>select{width:100%}[hidden]{display:none!important}</style></head><body><main id="data-backtest-view" class="active"><section id="core-harness"><h2>项目策略 · 已保存真实结果回放</h2><form id="db-form"><fieldset id="db-fields"><label>初始资金<input id="db-capital" type="number" value="1000000"></label></fieldset></form><button id="db-run">运行</button><button id="db-cancel">取消</button><select id="db-history"></select><p id="db-execution-summary" hidden></p><div id="db-primary-metrics" class="db-primary-metrics">${['策略','年化','超额','基准'].map(name=>`<article class="db-primary-card"><span>${name}</span><strong>--</strong><small>本次结果</small></article>`).join('')}</div><div id="db-secondary-metrics"></div>${coreChart}<div id="db-detail-table" hidden></div><p id="db-detail-empty">无明细</p><button id="db-export-metrics">指标</button><button id="db-export-report">JSON</button><button id="db-export-trades">成交</button><dialog id="db-log-dialog"><p class="db-log-empty">无日志</p></dialog></section><details id="short-example"><summary>三银行历史回放</summary>${shortPanel}</details></main><script type="module">import {mountCoreBacktest} from '/assets/core-backtest.js';import {mountShortBacktest} from '/assets/short-backtest.js';import {METRIC_DEFINITIONS} from '/backtest/spec.mjs';const root=document.querySelector('#core-harness'),field=id=>root.querySelector('#db-'+id);const request=async route=>{const r=await fetch('/test-core/'+route);return r.json();};const strategy={id:'core_volume_price_trend_v1',canRunBacktest:true};const state={spec:{metrics:METRIC_DEFINITIONS},catalog:[strategy]};window.corePlaybackTest=mountCoreBacktest({root,field,request,message:()=>{},readForm:()=>({}),setForm:config=>{field('capital').value=config.account.initialCash;},getState:()=>state});field('form').addEventListener('input',()=>window.corePlaybackTest.invalidate());window.corePlaybackTest.updateAvailability(strategy);await window.corePlaybackTest.refresh();mountShortBacktest();</script><script type="module" src="/assets/annual-backtest.js"></script></body></html>`;
  const {METRIC_DEFINITIONS}=await import(pathToFileURL(path.join(platform,'backtest/spec.mjs')));
  const {createReportView}=await import(pathToFileURL(path.join(platform,'backtest/report-view.mjs')));
  const respond=(res,value)=>res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(value));
  const server=http.createServer((req,res)=>{
    const url=new URL(req.url,'http://localhost'),route=url.pathname;
    if(req.method!=='GET'){posts.push(route);res.writeHead(405).end();return;}
    if(route==='/'){res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'}).end(html);return;}
    if(route.startsWith('/test-core/')){
      const key=route.slice('/test-core/'.length);
      respond(res,key==='execution-status'?{recentRuns:[core.job],activeRunId:null}:key==='runs'?{runs:[core.job]}:key.endsWith('/summary')?createReportView(core.report):key.endsWith('/result')?core.report:core.job);return;
    }
    if(route.startsWith('/strategy-backtest-api/short/')){
      const key=route.slice('/strategy-backtest-api/short/'.length);
      respond(res,key==='spec'?{canRun:true,defaults:short.report.config,metricDefinitions:METRIC_DEFINITIONS,activeRunId:null,recentRuns:[short.job]}:key==='runs'?{runs:[short.job]}:key.endsWith('/result')?short.report:short.job);return;
    }
    const file=path.resolve(platform,'.'+decodeURIComponent(route));
    if(file.startsWith(platform+path.sep)&&fs.existsSync(file)&&fs.statSync(file).isFile()){
      res.writeHead(200,{'Content-Type':/\.m?js$/.test(file)?'text/javascript':file.endsWith('.css')?'text/css':'application/octet-stream'}).end(fs.readFileSync(file));return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const {chromium}=require(path.join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));
  const executablePath=[chromium.executablePath(),'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p=>fs.existsSync(p));
  let browser;
  try{
    browser=await chromium.launch({headless:true,executablePath});
    const page=await browser.newPage({viewport:{width:1280,height:1050},acceptDownloads:true,reducedMotion:'no-preference'});
    page.on('pageerror',error=>errors.push(error.message));
    await page.goto('http://127.0.0.1:'+server.address().port,{waitUntil:'networkidle'});
    const c=page.locator('#core-harness');
    const cp=name=>c.locator(`[data-playback="${name}"]`);
    await c.locator('#db-chart svg').waitFor();await c.locator('#db-chart').scrollIntoViewIfNeeded();
    assert.equal(await c.locator('#db-chart').getAttribute('data-playback-index'),String(core.report.series.length-1));
    await cp('replay').click();
    await page.waitForFunction(()=>Number(document.querySelector('#db-chart').dataset.playbackProgress)>.25);
    await cp('toggle').click();const paused=await c.locator('#db-chart').getAttribute('data-playback-progress');
    await page.waitForTimeout(250);assert.equal(await c.locator('#db-chart').getAttribute('data-playback-progress'),paused);
    checks.push('核心策略已保存结果直接显示完整曲线，主动回放与暂停稳定');
    const coreIndex=Math.floor(core.report.series.length/2);
    await cp('seek').evaluate((el,index)=>{el.value=String(index);el.dispatchEvent(new Event('input',{bubbles:true}));},coreIndex);
    await c.locator('[data-db-chart=drawdown]').click();assert.equal(await cp('date').innerText(),core.report.series[coreIndex].date);
    assert.match(await c.locator('#db-chart svg title').textContent(),/回撤/);
    await c.locator('[data-db-chart=return]').click();checks.push('核心收益和回撤切换保留日期');
    const exportedEvent=page.waitForEvent('download');await c.locator('#db-export-svg').click();const exportFile=path.join(output,'core-full.svg');await(await exportedEvent).saveAs(exportFile);
    const {createChartSvg}=await import(pathToFileURL(path.join(platform,'assets/data-backtest-io.js')));assert.equal(fs.readFileSync(exportFile,'utf8'),createChartSvg(core.report,'return'));
    await c.locator('#db-capital').fill('950000');assert.equal(await c.locator('#db-chart').isHidden(),true);assert.equal(await c.locator('.db-playback').isHidden(),true);
    await c.locator('#db-history').selectOption('');await c.locator('#db-history').selectOption(core.job.runId);await c.locator('#db-chart svg').waitFor();checks.push('核心参数失效清除旧回放，历史结果可恢复，静态导出完整');
    await page.setViewportSize({width:390,height:844});await c.locator('#db-chart').scrollIntoViewIfNeeded();
    await page.waitForFunction(()=>document.querySelector('#db-chart svg').getAttribute('viewBox')==='0 0 460 330');
    const coreTitle=await c.locator('#db-chart text[y="29"]').textContent();assert.match(coreTitle,/核心量价/);assert.doesNotMatch(coreTitle,/三银行/);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);checks.push('手机显示实际策略标题，无横向溢出');
    await page.setViewportSize({width:1280,height:1050});await page.locator('#short-example>summary').click();await page.locator('#short-backtest-panel [data-sb=chart] svg').waitFor();
    const clipIds=await page.locator('clipPath').evaluateAll(nodes=>nodes.map(node=>node.id));assert.equal(clipIds.length,2);assert.equal(new Set(clipIds).size,2);checks.push('原项目与三银行图表共存时裁切标识独立');
    await c.locator('.db-playback').evaluate(el=>el.scrollIntoView({block:'start'}));await page.screenshot({path:path.join(output,'core-desktop.png')});
    assert.equal(JSON.stringify({core,short}),sourceBefore);assert.deepEqual(errors,[]);assert.deepEqual(posts,[]);
    const validation={ok:true,checkedAt:new Date().toISOString(),coreRunId:core.job.runId,checks,errors,posts};
    fs.writeFileSync(path.join(output,'validation.json'),JSON.stringify(validation,null,2));console.log(JSON.stringify(validation,null,2));
  }finally{if(browser)await browser.close();await new Promise(resolve=>server.close(resolve));}
})().catch(error=>{console.error(error);process.exitCode=1;});
