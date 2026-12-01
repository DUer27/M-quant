const {join}=require('node:path');
const os=require('node:os');
const fs=require('node:fs');
const assert=require('node:assert/strict');
const {chromium}=require(join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));

(async()=>{
  const executablePath=[chromium.executablePath(),'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p=>fs.existsSync(p));
  const browser=await chromium.launch({headless:true,executablePath});
  try{
    const page=await browser.newPage({viewport:{width:1440,height:1100},acceptDownloads:true});
    const errors=[];page.on('pageerror',error=>errors.push(error.message));
    page.on('request',request=>{if(request.url().endsWith('/short/runs')&&request.method()==='POST')console.log('回测请求',request.postData());});
    const directory=join(process.cwd(),'outputs/audits/short-backtest-20261129');fs.mkdirSync(directory,{recursive:true});
    await page.goto('http://127.0.0.1:5555/',{waitUntil:'domcontentloaded'});
    await page.locator('[data-view-target=data-backtest]').click();
    await page.locator('.db-validation-example>summary').click();
    const root=page.locator('#short-backtest-panel'),field=name=>root.locator(`[data-sb=${name}]`);
    await field('run').waitFor({state:'visible'});
    await page.waitForFunction(()=>!document.querySelector('[data-sb=run]').disabled);
    async function run(capital){
      await field('capital').fill(String(capital));
      const response=page.waitForResponse(r=>r.url().endsWith('/short/runs')&&r.request().method()==='POST');
      await field('run').click();const job=await (await response).json();assert.ok(job.runId);
      console.log('已创建任务',job.runId);
      await page.waitForFunction(id=>document.querySelector('[data-sb=meta]').textContent.includes(id)&&!document.querySelector('[data-sb=results]').hidden,job.runId);
      return job.runId;
    }
    const first=await run(1000000);
    assert.match(await field('strategy_return').innerText(),/2\.24%/);
    assert.equal(await field('trades').locator('tbody tr').count(),6);
    assert.equal(await field('metrics').locator('tbody tr').count(),21);
    assert.ok(await field('chart').locator('svg').count());
    await field('drawdown').click();assert.match(await field('chart').locator('svg title').textContent(),/回撤/);
    await field('return').click();
    for(const [type,file]of [['json','result.json'],['csv','fills.csv'],['svg','return.svg']]){
      const event=page.waitForEvent('download');await field(type).click();await(await event).saveAs(join(directory,file));
    }
    assert.equal(JSON.parse(fs.readFileSync(join(directory,'result.json'),'utf8')).runId,first);
    assert.match(fs.readFileSync(join(directory,'fills.csv'),'utf8'),new RegExp(first));
    assert.match(fs.readFileSync(join(directory,'return.svg'),'utf8'),/策略重新执行/);
    await field('capital').fill('950000');assert.equal(await field('results').isHidden(),true);assert.equal(await field('json').isDisabled(),true);
    const second=await run(950000);assert.notEqual(first,second);
    const changed=await(await page.request.get('http://127.0.0.1:5555/strategy-backtest-api/short/runs/'+second+'/result')).json();assert.equal(changed.config.initialCash,950000);
    const final=await run(1000000);
    await root.screenshot({path:join(directory,'desktop.png')});
    await page.setViewportSize({width:390,height:844});await root.screenshot({path:join(directory,'mobile.png')});
    const overflow=await page.evaluate(()=>{const root=document.querySelector('#short-backtest-panel'),right=root.getBoundingClientRect().right;return document.documentElement.scrollWidth>innerWidth||[...root.querySelectorAll('.db-primary-card,[data-sb=chart],.sb-form,.sb-history')].some(e=>e.getBoundingClientRect().right>right+1);});assert.equal(overflow,false);
    console.log('正在验证刷新恢复',final);
    await page.reload({waitUntil:'domcontentloaded'});await page.locator('[data-view-target=data-backtest]').click();
    await page.waitForFunction(id=>document.querySelector('[data-sb=meta]').textContent.includes(id),final);
    const formal=await(await page.request.get('http://127.0.0.1:5555/strategy-backtest-api/spec')).json();if(formal.canRunBacktest)assert.deepEqual(formal.execution.strategyIds,['core_volume_price_trend_v1']);
    const report=await(await page.request.get('http://127.0.0.1:5555/strategy-backtest-api/short/runs/'+final+'/result')).json();
    for(const file of report.artifacts)assert.equal(fs.existsSync(join(process.cwd(),'outputs/short-backtest/runs',final,file)),true,file);
    assert.deepEqual(errors,[]);
    const validation={checkedAt:new Date().toISOString(),runId:final,range:report.actualRange,observations:report.observations,fills:report.fills.length,
      metrics:report.metrics,fees:report.fees,finalAccount:report.finalAccount,checks:report.checks,
      browser:{exports:true,parameterChangeInvalidates:true,newExecution:true,reloadRestores:true,desktop:true,mobile:true,overflow,errors},otherProjectStrategiesStillGated:true};
    fs.writeFileSync(join(directory,'validation.json'),JSON.stringify(validation,null,2));
    console.log(JSON.stringify(validation));
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
