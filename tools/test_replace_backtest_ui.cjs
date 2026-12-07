// 仅在临时目录验收任务替换；合成年度数据和可控工作线程不构成策略业绩。
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {pathToFileURL}=require('node:url');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||path.join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));

(async()=>{
  const project=path.resolve(__dirname,'..'),platform=path.join(project,'platform/quant-factor-platform');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mquant-replace-ui-'));
  const load=file=>import(pathToFileURL(path.join(platform,file)));
  const {writeLongSnapshotFixture}=await load('tests/fixtures/long-snapshot-fixture.mjs');writeLongSnapshotFixture(root);
  const {createStrategyBacktestService}=await load('backtest/service.mjs');
  const workers=[],created=[],events=[],errors=[];let releaseOldStatus,delayed=false,active=0,maximum=0;
  const factory=kind=>job=>{
    const worker=new EventEmitter(),id=job.runId;
    const record={worker,kind,id,stopped:false};workers.push(record);active++;maximum=Math.max(maximum,active);events.push('start:'+id);
    worker.terminate=()=>record.stopping??=(async()=>{events.push('stop:'+id);await new Promise(resolve=>setTimeout(resolve,100));record.stopped=true;active--;events.push('exit:'+id);worker.emit('exit',1);return 1;})();
    return worker;
  };
  const handler=createStrategyBacktestService({projectRoot:root,getLiveStrategies:()=>[],getDefinitions:()=>[],workerFactories:{annual:factory('annual'),comparison:factory('comparison')},
    sendJson:(res,value,status=200)=>{if(status===202&&(value.runId||value.id))created.push(value);res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));},
    readJsonBody:async req=>{let body='';for await(const chunk of req)body+=chunk;return JSON.parse(body||'{}');}});
  const markup=fs.readFileSync(path.join(platform,'index.html'),'utf8');
  const start=markup.indexOf('        <div id="data-backtest-view"'),end=markup.indexOf('        <div id="position-stress-view"');assert.ok(start>0&&end>start);
  const fragment=markup.slice(start,end).replace('class="view db-page"','class="view db-page active"');
  const html=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/assets/styles.css"><link rel="stylesheet" href="/assets/data-backtest.css"><link rel="stylesheet" href="/assets/backtest-database.css"></head><body><main>${fragment}</main><script type="module" src="/assets/data-backtest.js"></script><script type="module" src="/assets/live-comparison.js"></script></body></html>`;
  const server=http.createServer(async(req,res)=>{
    try{
      const pathname=new URL(req.url,'http://localhost').pathname;
      if(req.method==='GET'&&created[0]?.runId&&pathname==='/strategy-backtest-api/runs/'+created[0].runId&&!delayed){delayed=true;await new Promise(resolve=>{releaseOldStatus=resolve;});}
      if(await handler(req,res,pathname))return;
      if(pathname==='/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(html);return;}
      const file=path.resolve(platform,'.'+pathname);
      if(!file.startsWith(platform+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){res.writeHead(404);res.end('missing');return;}
      res.writeHead(200,{'Content-Type':file.endsWith('.css')?'text/css':'text/javascript'});res.end(fs.readFileSync(file));
    }catch(error){res.writeHead(500,{'Content-Type':'application/json'});res.end(JSON.stringify({error:error.message}));}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+server.address().port;
  const output=process.env.MQUANT_UI_OUTPUT||path.join(project,'outputs/audits/replace-running-backtest-20261207');fs.mkdirSync(output,{recursive:true});
  let browser;
  const get=async route=>(await fetch(base+'/strategy-backtest-api/'+route)).json();
  try{
    browser=await chromium.launch({headless:true,channel:'msedge'});const page=await browser.newPage({viewport:{width:1440,height:1050}});page.setDefaultTimeout(20000);page.on('pageerror',error=>errors.push(error.message));
    await page.goto(base,{waitUntil:'networkidle'});const f=id=>page.locator('#db-'+id),b=id=>page.locator(`[data-br="${id}"]`);
    await f('run').waitFor({state:'visible'});await page.waitForFunction(()=>!document.querySelector('#db-run').disabled);
    await f('run').click();await page.waitForFunction(()=>document.querySelector('#db-run').textContent.includes('中断旧任务')&&!document.querySelector('#db-run').disabled);
    assert.equal(created.length,1);assert.equal(await f('fields').isDisabled(),false);
    await f('start').fill('2024-01-01');await f('end').fill('2024-12-31');await f('run').click();
    await page.waitForFunction(()=>document.querySelector('#db-run').textContent.includes('中断旧任务')&&!document.querySelector('#db-run').disabled);
    assert.equal(created.length,2);assert.equal(created[1].replacedRunId,created[0].runId);
    assert.equal((await get('runs/'+created[0].runId)).status,'cancelled');assert.equal(created[1].config.period.start,'2024-01-01');
    assert.ok(events.indexOf('exit:'+workers[0].id)<events.indexOf('start:'+workers[1].id));
    releaseOldStatus?.();await page.waitForTimeout(1200);
    assert.equal((await get('runs/'+created[1].runId)).status,'running');assert.equal(await f('run').isDisabled(),false);assert.doesNotMatch(await f('message').innerText(),/旧任务自动中断|运行未开始/);
    await f('run').scrollIntoViewIfNeeded();await page.screenshot({path:path.join(output,'replace-running-desktop.png')});
    await b('clear').click();await b('live-start').fill('2024-01-01');await b('live-end').fill('2024-12-31');await page.locator('[data-br-strategy-select="core_volume_price_trend_v1"]').check();
    await b('compare').click();await page.waitForFunction(()=>document.querySelector('[data-br="compare"]').textContent.includes('中断旧任务')&&!document.querySelector('[data-br="compare"]').disabled);
    assert.equal(created.length,3);assert.equal(created[2].replacedRunId,created[1].runId);assert.equal((await get('runs/'+created[1].runId)).status,'cancelled');
    await b('compare').click();await page.waitForFunction(()=>document.querySelector('[data-br="compare"]').textContent.includes('中断旧任务')&&!document.querySelector('[data-br="compare"]').disabled);
    assert.equal(created.length,4);assert.equal(workers[2].stopped,true);assert.equal(active,1);assert.equal(maximum,1);
    await b('cancel-live').click();await page.waitForTimeout(300);assert.equal(active,0);assert.equal(await b('compare').isDisabled(),false);
    await page.setViewportSize({width:390,height:844});await b('compare').scrollIntoViewIfNeeded();await page.screenshot({path:path.join(output,'replace-running-mobile.png')});
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({checks:['运行时可修改参数并直接开始新回测','旧线程退出后才创建新线程','旧查询迟到不会覆盖新任务状态','对比回测自动中断普通回测','对比页可直接重新运行且取消后按钮恢复'],created:created.length,maxSimultaneousWorkers:maximum,pageErrors:errors,output},null,2));
  }finally{
    releaseOldStatus?.();if(browser)await browser.close();for(const record of workers)await record.worker.terminate();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
