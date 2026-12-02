// 只读已保存的核心/三银行结果。年度曲线仅为内存合成UI样例，不写入真实回测目录。
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
(async()=>{
  const project=path.resolve(__dirname,'..'),platform=path.join(project,'platform/quant-factor-platform');
  const output=path.join(project,'outputs/audits/backtest-chart-playback-20261201');fs.mkdirSync(output,{recursive:true});
  const json=file=>JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
  const saved=(folder)=>{const directory=path.join(project,'outputs',folder),{runId}=json(path.join(directory,'latest-run.json'));return {job:json(path.join(directory,'runs',runId,'job.json')),report:json(path.join(directory,'runs',runId,'result.json'))};};
  const core=saved('core-backtest'),short=saved('short-backtest');
  const sourceBefore=JSON.stringify({core,short}),checks=[],errors=[],posts=[];
  const annual={...structuredClone(core.report),runId:'synthetic-annual-chart-test',name:'合成年度图表测试（不是实际收益）',observations:0,fills:[],
    config:{...structuredClone(core.report.config),period:{start:'2023-01-01',end:'2025-12-31',endPolicy:'explicit'}},
    strategy:{id:'synthetic_chart_only',name:'年度图表测试'},dataAudit:{minMembers:5001,maxMembers:5600},
    corporateActions:{taxNotice:'仅用于日期回放测试的合成数据，不代表真实全A业绩或准入。'},
    provenance:{source:'test_fixture',sourceName:'内存合成图表数据，不是实际回测',snapshotId:'synthetic-chart-only'},series:[],yearly:[]};
  let peak=1,excessPeak=1;
  for(let day=new Date('2022-12-30T00:00:00Z');day<=new Date('2025-12-31T00:00:00Z');day.setUTCDate(day.getUTCDate()+1)){
    if([0,6].includes(day.getUTCDay()))continue;
    const i=annual.series.length,nav=1+i*.0002+Math.sin(i/15)*.01,benchmarkNav=1+i*.0001,excessNav=nav/benchmarkNav;
    peak=Math.max(peak,nav);excessPeak=Math.max(excessPeak,excessNav);
    annual.series.push({date:day.toISOString().slice(0,10),nav,benchmarkNav,excessNav,drawdown:1-nav/peak,excessDrawdown:1-excessNav/excessPeak});
  }
  annual.observations=annual.series.length-1;annual.finalAccount={equity:annual.series.at(-1).nav*1e6};
  for(const year of ['2023','2024','2025']){
    const points=annual.series.filter(p=>p.date.startsWith(year)),index=annual.series.indexOf(points[0]),before=annual.series[index-1];
    annual.yearly.push({period:year,observations:points.length,strategyReturn:points.at(-1).nav/before.nav-1,benchmarkReturn:points.at(-1).benchmarkNav/before.benchmarkNav-1,excessReturn:points.at(-1).excessNav/before.excessNav-1});
  }
  const annualJob={runId:annual.runId,status:'succeeded',config:annual.config};
  const index=fs.readFileSync(path.join(platform,'index.html'),'utf8');
  const styles=[...index.matchAll(/<link[^>]+rel="stylesheet"[^>]*>/g)].map(m=>m[0]).join('\n');
  const annualPanel=index.match(/<section id="annual-backtest-panel"[\s\S]*?<\/section>/)[0];
  const shortPanel=index.match(/<section id="short-backtest-panel"[\s\S]*?<\/section>/)[0];
  const coreChart=index.match(/<section class="panel db-chart-panel"[\s\S]*?<\/section>/)[0];
  const html=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${styles}<title>项目及年度回放验收</title><style>body{padding:16px;margin:0}main{max-width:1100px;margin:auto;min-width:0}#data-backtest-view{display:block!important}section{min-width:0}#core-harness{display:grid;gap:12px}#core-harness>select{width:100%}[hidden]{display:none!important}</style></head><body><main id="data-backtest-view" class="active"><section id="core-harness"><h2>项目策略 · 已保存真实结果回放</h2><form id="db-form"><fieldset id="db-fields"><label>初始资金<input id="db-capital" type="number" value="1000000"></label></fieldset></form><button id="db-run">运行</button><button id="db-cancel">取消</button><select id="db-history"></select><p id="db-execution-summary" hidden></p><div id="db-primary-metrics" class="db-primary-metrics">${['策略','年化','超额','基准'].map(name=>`<article class="db-primary-card"><span>${name}</span><strong>--</strong><small>本次结果</small></article>`).join('')}</div><div id="db-secondary-metrics"></div>${coreChart}<div id="db-detail-table" hidden></div><p id="db-detail-empty">无明细</p><button id="db-export-metrics">指标</button><button id="db-export-report">JSON</button><button id="db-export-trades">成交</button><dialog id="db-log-dialog"><p class="db-log-empty">无日志</p></dialog></section>${annualPanel}<details id="short-example"><summary>三银行历史回放</summary>${shortPanel}</details></main><script type="module">import {mountCoreBacktest} from '/assets/core-backtest.js';import {mountShortBacktest} from '/assets/short-backtest.js';import {METRIC_DEFINITIONS} from '/backtest/spec.mjs';const root=document.querySelector('#core-harness'),field=id=>root.querySelector('#db-'+id);const request=async route=>{const r=await fetch('/test-core/'+route);return r.json();};const strategy={id:'core_volume_price_trend_v1',canRunBacktest:true};const state={spec:{metrics:METRIC_DEFINITIONS},catalog:[strategy]};window.corePlaybackTest=mountCoreBacktest({root,field,request,message:()=>{},readForm:()=>({}),setForm:config=>{field('capital').value=config.account.initialCash;},getState:()=>state});field('form').addEventListener('input',()=>window.corePlaybackTest.invalidate());window.corePlaybackTest.updateAvailability(strategy);await window.corePlaybackTest.refresh();mountShortBacktest();</script><script type="module" src="/assets/annual-backtest.js"></script></body></html>`;
  const {METRIC_DEFINITIONS}=await import(pathToFileURL(path.join(platform,'backtest/spec.mjs')));
  const respond=(res,value)=>res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(value));
  const server=http.createServer((req,res)=>{
    const url=new URL(req.url,'http://localhost'),route=url.pathname;
    if(req.method!=='GET'){posts.push(route);res.writeHead(405).end();return;}
    if(route==='/'){res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'}).end(html);return;}
    if(route.startsWith('/test-core/')){
      const key=route.slice('/test-core/'.length);
      respond(res,key==='execution-status'?{recentRuns:[core.job],activeRunId:null}:key==='runs'?{runs:[core.job]}:key.endsWith('/result')?core.report:core.job);return;
    }
    if(route.startsWith('/strategy-backtest-api/annual/')){
      const key=route.slice('/strategy-backtest-api/annual/'.length);
      if(key.endsWith('/result')){setTimeout(()=>respond(res,annual),200);return;}
      respond(res,key==='spec'?{canSubmit:false,preparation:{running:false},runs:[annualJob],activeRunId:null,readiness:null}:annualJob);return;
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
    const c=page.locator('#core-harness'),a=page.locator('#annual-backtest-panel');
    const cp=name=>c.locator(`[data-playback="${name}"]`),ap=name=>a.locator(`[data-playback="${name}"]`);
    await c.locator('#db-chart svg').waitFor();await c.locator('#db-chart').scrollIntoViewIfNeeded();
    await page.waitForFunction(()=>Number(document.querySelector('#db-chart').dataset.playbackProgress)>.25);
    await cp('toggle').click();const paused=await c.locator('#db-chart').getAttribute('data-playback-progress');
    await page.waitForTimeout(250);assert.equal(await c.locator('#db-chart').getAttribute('data-playback-progress'),paused);
    checks.push('核心策略已保存结果自动回放，暂停稳定');
    const coreIndex=Math.floor(core.report.series.length/2);
    await cp('seek').evaluate((el,index)=>{el.value=String(index);el.dispatchEvent(new Event('input',{bubbles:true}));},coreIndex);
    await c.locator('[data-db-chart=drawdown]').click();assert.equal(await cp('date').innerText(),core.report.series[coreIndex].date);
    assert.match(await c.locator('#db-chart svg title').textContent(),/回撤/);
    await c.locator('[data-db-chart=return]').click();checks.push('核心收益和回撤切换保留日期');
    const exportedEvent=page.waitForEvent('download');await c.locator('#db-export-svg').click();const exportFile=path.join(output,'core-full.svg');await(await exportedEvent).saveAs(exportFile);
    const {createChartSvg}=await import(pathToFileURL(path.join(platform,'assets/data-backtest-io.js')));assert.equal(fs.readFileSync(exportFile,'utf8'),createChartSvg(core.report,'return'));
    await c.locator('#db-capital').fill('950000');assert.equal(await c.locator('#db-chart').isHidden(),true);assert.equal(await c.locator('.db-playback').isHidden(),true);
    await c.locator('#db-history').selectOption('');await c.locator('#db-history').selectOption(core.job.runId);await c.locator('#db-chart svg').waitFor();checks.push('核心参数失效清除旧回放，历史结果可恢复，静态导出完整');
    assert.equal(await a.locator('[data-annual=run]').isDisabled(),true);assert.equal(await a.locator('[data-annual=result]').isHidden(),true);assert.equal(await a.locator('.db-playback').isHidden(),true);
    checks.push('年度没有成功结果时隐藏回放，不改变数据准入');
    await a.locator('[data-annual=history]').selectOption(annual.runId);await a.locator('[data-annual=chart] svg').waitFor();await a.locator('[data-annual=chart]').scrollIntoViewIfNeeded();
    await page.waitForFunction(()=>Number(document.querySelector('[data-annual=chart]').dataset.playbackProgress)>.25);await ap('toggle').click();
    const crossYear=annual.series.findIndex(p=>p.date==='2024-01-02');
    await ap('seek').evaluate((el,index)=>{el.value=String(index);el.dispatchEvent(new Event('input',{bubbles:true}));},crossYear);
    await a.locator('[data-annual-chart=drawdown]').click();assert.equal(await ap('date').innerText(),'2024-01-02');assert.match(await a.locator('[data-annual=chart] svg title').textContent(),/回撤/);
    assert.equal(await a.locator('[data-annual-chart=drawdown]').getAttribute('aria-selected'),'true');checks.push('年度合成曲线可跨年拖动和切换回撤，日期准确');
    await ap('speed').selectOption('64');await ap('toggle').click();await a.locator('[data-annual=chart]').scrollIntoViewIfNeeded();
    await page.waitForFunction(before=>Number(document.querySelector('[data-annual=chart]').dataset.playbackProgress)>before+8,crossYear);await ap('toggle').click();checks.push('长区间64倍速有效');
    const jsonEvent=page.waitForEvent('download');await a.locator('[data-annual=export]').click();const annualExport=path.join(output,'annual-synthetic-export.json');await(await jsonEvent).saveAs(annualExport);assert.equal(json(annualExport).series.length,annual.series.length);checks.push('年度导出保留完整序列，不截取播放进度');
    await page.setViewportSize({width:390,height:844});await c.locator('#db-chart').scrollIntoViewIfNeeded();
    await page.waitForFunction(()=>document.querySelector('#db-chart svg').getAttribute('viewBox')==='0 0 460 330');
    const coreTitle=await c.locator('#db-chart text[y="29"]').textContent();assert.match(coreTitle,/核心量价/);assert.doesNotMatch(coreTitle,/三银行/);
    await a.locator('[data-annual=chart]').scrollIntoViewIfNeeded();await page.waitForFunction(()=>document.querySelector('[data-annual=chart] svg').getAttribute('viewBox')==='0 0 460 330');
    assert.match(await a.locator('[data-annual=chart] text[y="29"]').textContent(),/年度图表测试/);assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);
    await a.locator('.db-playback').evaluate(el=>el.scrollIntoView({block:'start'}));await page.screenshot({path:path.join(output,'annual-mobile-synthetic.png')});checks.push('手机显示实际策略标题，无横向溢出');
    await page.setViewportSize({width:1280,height:1050});await page.locator('#short-example>summary').click();await page.locator('#short-backtest-panel [data-sb=chart] svg').waitFor();
    const clipIds=await page.locator('clipPath').evaluateAll(nodes=>nodes.map(node=>node.id));assert.equal(clipIds.length,3);assert.equal(new Set(clipIds).size,3);checks.push('核心、年度及三银行共存时裁切标识独立');
    await a.locator('[data-annual=capital]').fill('950000');assert.equal(await a.locator('[data-annual=result]').isHidden(),true);assert.equal(await c.locator('#db-chart svg').count(),1);
    await a.locator('[data-annual=history]').selectOption('');await a.locator('[data-annual=history]').selectOption(annual.runId);
    await a.locator('[data-annual=capital]').fill('960000');await page.waitForTimeout(350);assert.equal(await a.locator('[data-annual=result]').isHidden(),true);
    checks.push('年度参数改变取消回放，迟到的历史响应不会覆盖新参数，其他图表不受影响');
    await c.locator('.db-playback').evaluate(el=>el.scrollIntoView({block:'start'}));await page.screenshot({path:path.join(output,'core-desktop.png')});
    assert.equal(JSON.stringify({core,short}),sourceBefore);assert.deepEqual(errors,[]);assert.deepEqual(posts,[]);
    const validation={ok:true,checkedAt:new Date().toISOString(),coreRunId:core.job.runId,annualData:'memory_synthetic_ui_only',annualPoints:annual.series.length,checks,errors,posts};
    fs.writeFileSync(path.join(output,'validation.json'),JSON.stringify(validation,null,2));console.log(JSON.stringify(validation,null,2));
  }finally{if(browser)await browser.close();await new Promise(resolve=>server.close(resolve));}
})().catch(error=>{console.error(error);process.exitCode=1;});
