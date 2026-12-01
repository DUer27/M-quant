// 明确的内存合成UI样例；不向生产行情、策略运行或回测数据库写入结果。
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
(async()=>{
  const project=path.resolve(__dirname,'..'),platform=path.join(project,'platform/quant-factor-platform');
  const output=path.join(project,'outputs/audits/comparison-charts-20261201');fs.mkdirSync(output,{recursive:true});
  const {METRIC_DEFINITIONS}=await import(pathToFileURL(path.join(platform,'backtest/spec.mjs')));
  const createRow=(id,period,index)=>{
    const metrics=Object.fromEntries(METRIC_DEFINITIONS.map(def=>[def.id,def.unit==='percent'?.02:def.unit==='count'?10:.8]));
    Object.assign(metrics,{strategy_return:index%2?-.06:.12,max_drawdown:index%2?.14:.08,trade_win_rate:index%2?.4:.65,profit_loss_ratio:index%2?null:1.8,sharpe:index%2?-.4:1.2,sortino:index%2?-.3:2,winning_trades:index%2?8:13,losing_trades:index%2?12:7,max_drawdown_interval:{start:period+'-02-01',end:period+'-03-01'}});
    return {id,runId:id,strategyId:id,strategyName:'合成测试策略 '+String.fromCharCode(65+index),engineLabel:'仅UI测试',period,start:period+'-01-01',end:period+'-12-31',metrics,
      metricAvailability:{profit_loss_ratio:metrics.profit_loss_ratio===null?{status:'unavailable',reason:'缺少已平仓周期'}:{status:'available'}}};
  };
  const fixture={rows:[createRow('ui-test-a','2023',0),createRow('ui-test-b','2023',1),createRow('ui-test-a','2024',0),createRow('ui-test-b','2024',1)],metrics:METRIC_DEFINITIONS};
  fixture.rows[2].metrics.strategy_return=.3;
  const original=JSON.stringify(fixture),errors=[],checks=[];
  const html=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/assets/styles.css"><link rel="stylesheet" href="/assets/data-backtest.css"><link rel="stylesheet" href="/assets/backtest-database.css"><link rel="stylesheet" href="/assets/comparison-charts.css"><style>body{margin:0;padding:16px}main{max-width:1100px;margin:auto;min-width:0}</style><title>指标柱状图验收（合成数据）</title></head><body><main class="br-panel"><p>以下为合成图表测试，不是真实策略业绩。</p><section id="charts"></section></main><script type="module">import {mountComparisonCharts} from '/assets/comparison-charts.js';window.fixture=${JSON.stringify(fixture).replaceAll('<','\\u003c')};window.charts=mountComparisonCharts({container:document.querySelector('#charts')});</script></body></html>`;
  const server=http.createServer((req,res)=>{
    const route=new URL(req.url,'http://localhost').pathname;if(route==='/'){res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'}).end(html);return;}
    const file=path.resolve(platform,'.'+route);if(file.startsWith(platform+path.sep)&&fs.existsSync(file)&&fs.statSync(file).isFile()){res.writeHead(200,{'Content-Type':file.endsWith('.js')?'text/javascript':'text/css'}).end(fs.readFileSync(file));return;}res.writeHead(404).end();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const {chromium}=require(path.join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));
  const executablePath=[chromium.executablePath(),'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p=>fs.existsSync(p));
  let browser;
  try{
    browser=await chromium.launch({headless:true,executablePath});
    const page=await browser.newPage({viewport:{width:1280,height:850},reducedMotion:'no-preference'});page.on('pageerror',e=>errors.push(e.message));
    const url='http://127.0.0.1:'+server.address().port;await page.goto(url,{waitUntil:'networkidle'});
    assert.equal(await page.locator('#charts').isHidden(),true);
    const start=await page.evaluate(async()=>{
      window.charts.setComparison(window.fixture);
      const bars=[...document.querySelectorAll('[data-bc-metric=strategy_return] [data-bc-bar]')];
      const initial=bars.map(bar=>getComputedStyle(bar).transform);
      await new Promise(requestAnimationFrame);await new Promise(resolve=>setTimeout(resolve,70));
      return {initial,progress:bars.map(bar=>getComputedStyle(bar).transform)};
    });
    assert.ok(start.initial.every(value=>value==='matrix(1, 0, 0, 0, 0, 0)'));
    assert.notEqual(start.progress[0],'matrix(1, 0, 0, 0, 0, 0)');assert.equal(start.progress[1],'matrix(1, 0, 0, 0, 0, 0)');
    assert.equal(await page.locator('.bc-card').count(),6);checks.push('柱子从零逐个展开，后续柱子按顺序延迟出现');
    await page.locator('[data-bc=toggle]').click();
    const paused=await page.locator('#charts').evaluate(el=>el.getAnimations({subtree:true}).map(animation=>animation.currentTime));
    await page.waitForTimeout(250);assert.deepEqual(await page.locator('#charts').evaluate(el=>el.getAnimations({subtree:true}).map(animation=>animation.currentTime)),paused);checks.push('暂停后所有柱状动画保持位置');
    const returnCard=page.locator('[data-bc-metric=strategy_return]');assert.equal(await returnCard.locator('.bc-negative').getAttribute('data-value'),'-0.06');assert.match(await returnCard.innerText(),/-6.00%/);checks.push('负收益从零基线向下展示，保留负号');
    await page.locator('[data-bc=replay]').click();const last=page.locator('.bc-card').last();
    await page.waitForTimeout(120);assert.ok((await last.evaluate(el=>el.getAnimations({subtree:true}).map(a=>a.currentTime))).every(time=>time===0));
    await last.scrollIntoViewIfNeeded();await page.waitForFunction(()=>[...document.querySelectorAll('.bc-card')].at(-1).getAnimations({subtree:true}).some(a=>a.currentTime>20));checks.push('屏幕外图表等待滚动后再展开，不会提前播放完');
    await page.locator('[data-bc=group]').selectOption('trade');assert.equal(await page.locator('.bc-card').count(),4);assert.ok(await page.locator('[data-bc-metric=winning_trades]').count());assert.ok(await page.locator('[data-bc-metric=losing_trades]').count());checks.push('胜率、日胜率、盈利次数和亏损次数分别比较');
    await page.locator('[data-bc=group]').selectOption('ratio');const ratio=page.locator('[data-bc-metric=profit_loss_ratio]');assert.equal(await ratio.locator('[data-bc-bar][data-value=""]').count(),1);assert.match(await ratio.innerText(),/缺少已平仓周期/);checks.push('不可用指标显示原因，不画成零值柱子');
    await page.locator('[data-bc=group]').selectOption('all');assert.equal(await page.locator('.bc-card').count(),20);assert.equal(await page.locator('[data-bc-metric=max_drawdown_interval]').count(),0);checks.push('20个数值指标自动绘图，日期区间保留详情查看');
    const color=await page.locator('.bc-letter').first().getAttribute('style');await page.locator('[data-bc=period]').selectOption('2024');assert.equal(await returnCard.locator('[data-bc-bar]').first().getAttribute('data-value'),'0.3');assert.equal(await page.locator('.bc-letter').first().getAttribute('style'),color);checks.push('各年度分开比较，同一策略颜色一致');
    await page.evaluate(()=>{
      const next=structuredClone(window.fixture);next.rows=next.rows.filter(row=>row.period==='2024');
      const added=structuredClone(next.rows[0]);added.id=added.runId=added.strategyId='new-future-id-not-in-history';added.strategyName='以后新增的策略（仅测试）';added.metrics.strategy_return=.23;next.rows.push(added);
      next.metrics.push({id:'new_metric',label:'以后新增的数值指标',unit:'ratio'});for(const row of next.rows)row.metrics.new_metric=2.3;
      window.charts.setComparison(next);
    });
    assert.equal(await page.locator('.bc-legend-item').count(),3);assert.match(await page.locator('.bc-legend').innerText(),/以后新增/);assert.equal(await page.locator('[data-bc-metric=new_metric]').count(),1);checks.push('新策略和新数值指标直接套用组件，无须另写图表代码');
    await page.locator('[data-bc=group]').selectOption('key');
    for(const card of await page.locator('.bc-card').all()){await card.scrollIntoViewIfNeeded();await page.waitForTimeout(1050);}
    await page.locator('#charts').screenshot({path:path.join(output,'desktop-synthetic.png')});
    await page.setViewportSize({width:390,height:844});
    await page.evaluate(()=>{const data=structuredClone(window.fixture);data.rows=Array.from({length:10},(_,index)=>({...structuredClone(data.rows[0]),id:'many-'+index,runId:'many-'+index,strategyName:'十策略布局测试 '+index,period:'2023'}));window.charts.setComparison(data);});
    await page.waitForTimeout(100);assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);
    assert.ok(await returnCard.locator('.bc-plot-scroll').evaluate(el=>el.scrollWidth>el.clientWidth));
    await page.locator('#charts').screenshot({path:path.join(output,'mobile-synthetic.png')});checks.push('手机十策略可在图内横向查看，页面不溢出');
    await page.evaluate(()=>window.charts.clear());assert.equal(await page.locator('#charts').isHidden(),true);assert.equal(await page.locator('.bc-card').count(),0);checks.push('清空选择或改变参数时取消旧动画和旧图表');
    const reduced=await browser.newPage({viewport:{width:1280,height:850},reducedMotion:'reduce'});reduced.on('pageerror',e=>errors.push(e.message));await reduced.goto(url,{waitUntil:'networkidle'});
    await reduced.evaluate(()=>window.charts.setComparison(window.fixture));assert.equal(await reduced.locator('#charts').getAttribute('data-animation-state'),'complete');assert.equal(await reduced.locator('#charts').evaluate(el=>el.getAnimations({subtree:true}).length),0);await reduced.close();checks.push('遵循系统减少动态效果设置');
    assert.equal(JSON.stringify(fixture),original);assert.deepEqual(errors,[]);
    const validation={ok:true,checkedAt:new Date().toISOString(),data:'memory_synthetic_ui_only',checks,errors};fs.writeFileSync(path.join(output,'browser-validation.json'),JSON.stringify(validation,null,2));console.log(JSON.stringify(validation,null,2));
  }finally{if(browser)await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
})().catch(error=>{console.error(error);process.exitCode=1;});
