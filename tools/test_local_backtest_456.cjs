// 真实本机HTTP、浏览器、Worker与进程重启；数据全部在临时目录中合成，不触碰实际服务/三年底库。
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {spawn}=require('node:child_process'),{pathToFileURL}=require('node:url');
const {chromium}=require(path.join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));

(async()=>{
  const project=path.resolve(__dirname,'..'),root=fs.mkdtempSync(path.join(os.tmpdir(),'mquant-local-456-'));
  const output=process.env.MQUANT_UI_OUTPUT||path.join(project,'outputs/audits/local-backtest-456-current');fs.mkdirSync(output,{recursive:true});
  const {writeLocalAcceptanceFixture}=await import(pathToFileURL(path.join(project,'platform/quant-factor-platform/tests/fixtures/local-acceptance-fixture.mjs')));
  const {createResultsDatabase}=await import(pathToFileURL(path.join(project,'platform/quant-factor-platform/backtest/results-database.mjs')));
  const {DatabaseSync}=await import('node:sqlite');
  const {auditThreeYearBatch}=await import('./three_year_batch_acceptance.mjs');
  const submitted=new Map();
  const fixture=writeLocalAcceptanceFixture(root),checks=[],errors=[],stderr=[];let server,browser,page,base;
  const strategyCount=fixture.strategyIds.length;
  function checkStrategies(items){
    assert.deepEqual(items.map(item=>item.strategyId).sort(),[...fixture.strategyIds].sort());
  }
  const progress=value=>console.log(JSON.stringify(value));
  async function start(){
    const child=spawn(process.execPath,[path.join(project,'tools/local_backtest_fixture_server.mjs'),root],{cwd:project,windowsHide:true,stdio:['ignore','pipe','pipe']});server=child;
    const ready=await new Promise((resolve,reject)=>{let buffer='';const timer=setTimeout(()=>reject(Error('隔离服务启动超时')),30000);
      child.stderr.on('data',chunk=>stderr.push(chunk.toString()));child.on('error',reject);child.on('exit',code=>{clearTimeout(timer);reject(Error('隔离服务提前退出 '+code));});
      child.stdout.on('data',chunk=>{buffer+=chunk;for(const line of buffer.split('\n').slice(0,-1)){try{const event=JSON.parse(line);if(event.event==='ready'){clearTimeout(timer);resolve(event);}}catch{}}buffer=buffer.slice(buffer.lastIndexOf('\n')+1);});
    });base=ready.base;progress(ready);return ready;
  }
  async function stop(){if(!server||server.exitCode!==null)return;const child=server;await new Promise(resolve=>{child.once('exit',resolve);child.kill();});server=null;}
  async function request(route,input){const response=await fetch(base+route,input===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)});const result=await response.json();assert.ok(response.ok,JSON.stringify(result));return result;}
  async function until(action,predicate,timeout=120000){const end=Date.now()+timeout;let value;while(Date.now()<end){value=await action();if(predicate(value))return value;await new Promise(resolve=>setTimeout(resolve,150));}throw Error('隔离验收等待超时：'+JSON.stringify(value));}
  function integrity(){const results=new DatabaseSync(path.join(root,'outputs/backtest-database/results.sqlite'),{readOnly:true}),queue=new DatabaseSync(path.join(root,'outputs/backtest-batches/queue.sqlite'),{readOnly:true});
    try{assert.equal(Object.values(results.prepare('PRAGMA integrity_check').get())[0],'ok');assert.equal(Object.values(queue.prepare('PRAGMA integrity_check').get())[0],'ok');}finally{results.close();queue.close();}}
  async function auditBatch(batch){
    const saved=await auditThreeYearBatch({request,batchId:batch.batchId,...submitted.get(batch.batchId)});
    integrity();return saved;
  }
  async function pageRange(startDate,endDate){const field=id=>page.locator('#db-'+id);await field('start').fill(startDate);await field('end-policy').selectOption('explicit');await field('end').fill(endDate);}
  async function clickBatch(start,end){
    await pageRange(start,end);
    const fractionalSharePolicy=await page.locator('#db-fractional').inputValue();
    const response=page.waitForResponse(res=>res.request().method()==='POST'&&new URL(res.url()).pathname==='/strategy-backtest-api/batches');
    await page.locator('#db-run-all').click();
    const receipt=await response,created=await receipt.json();assert.equal(receipt.status(),202,JSON.stringify(created));
    const dates=fixture.calendar.filter(date=>date>=start&&date<=end);
    submitted.set(created.batchId,{submission:receipt.request().postDataJSON(),expected:{start,end,actualStart:dates[0],actualEnd:dates.at(-1),observations:dates.length,fractionalSharePolicy}});
    return until(()=>request('/strategy-backtest-api/batches/'+created.batchId),batch=>batch.status==='running'&&batch.items.every(item=>item.status==='running'));
  }
  try{
    const first=await start();browser=await chromium.launch({headless:true,channel:'msedge'});page=await browser.newPage({viewport:{width:1440,height:1000}});page.setDefaultTimeout(20000);
    page.on('pageerror',error=>errors.push(error.message));await page.goto(base);await page.waitForFunction(count=>document.querySelector('#db-strategy').options.length===count&&!document.querySelector('#db-fields').disabled,strategyCount);
    // 仅检查表单默认值，不提交长区间。
    await pageRange('2023-01-01','2025-12-31');
    assert.equal(await page.locator('#db-fractional').inputValue(),'floor_with_audit');
    assert.match(await page.locator('#db-fractional-note').innerText(),/估值差/);
    await pageRange('2023-01-03','2023-01-06');
    assert.equal(await page.locator('#db-fractional').inputValue(),'block');
    checks.push('三年表单默认向下取整并披露估值差，短区间自动恢复严格模式');
    const batch=await clickBatch('2023-01-03','2023-01-06');checkStrategies(batch.items);assert.equal(batch.concurrency,strategyCount);assert.equal(new Set(batch.items.map(item=>item.runId)).size,strategyCount);
    await page.reload();await page.locator('#db-batch-status').filter({hasText:`同时运行 ${strategyCount} 条`}).waitFor();
    await page.screenshot({path:path.join(output,`parallel-${strategyCount}-running.png`),fullPage:true});
    await request('/__test__/release',{});const done=await until(()=>request('/strategy-backtest-api/batches/'+batch.batchId),row=>!['queued','running'].includes(row.status));
    const firstRows=await auditBatch(done);await page.locator('#db-batch-status').filter({hasText:'全部完成并归档'}).waitFor();
    await page.screenshot({path:path.join(output,`parallel-${strategyCount}-archived.png`),fullPage:true});
    checks.push(`4：页面一次提交${strategyCount}条，${strategyCount}个独立真实Worker同时运行，刷新保留，四日合成账户全部成功并归档`);
    checks.push(`5：${strategyCount}条逐一读回策略/类别/股票池/日期/快照，结果与队列SQLite完整性均为ok`);
    await until(()=>page.locator('#db-run-all').isEnabled(),value=>value);
    await request('/__test__/hold',{});const interrupted=await clickBatch('2023-01-03','2023-01-10'),oldIds=interrupted.items.map(item=>item.runId);
    await stop();const second=await start();assert.notEqual(second.pid,first.pid);await page.goto(base);
    const paused=await request('/strategy-backtest-api/batches/'+interrupted.batchId);assert.equal(paused.status,'paused');assert.equal(paused.pauseCode,'SERVICE_RESTARTED');assert.deepEqual(paused.items.map(item=>item.runId),oldIds);
    await assert.rejects(auditBatch(paused),/paused/);
    for(const id of oldIds)assert.equal((await request('/strategy-backtest-api/runs/'+id)).status,'interrupted');
    await page.getByRole('button',{name:'继续已保存的批量任务',exact:true}).click();
    const restarted=await until(()=>request('/strategy-backtest-api/batches/'+interrupted.batchId),row=>row.items.every(item=>item.runId&&!oldIds.includes(item.runId)&&item.status==='running'));
    assert.ok(restarted.items.every(item=>item.previousAttempts?.length===1));await request('/__test__/release',{});
    const resumed=await until(()=>request('/strategy-backtest-api/batches/'+interrupted.batchId),row=>!['queued','running'].includes(row.status));
    const secondRows=await auditBatch(resumed);checks.push(`6：实际终止并重启独立Node进程，${oldIds.length}个旧runId标记中断，页面继续后保留旧收据并按原参数重跑，六日合成区间全部成功`);
    await page.locator('#db-batch-status').filter({hasText:'全部完成并归档'}).waitFor();await page.screenshot({path:path.join(output,'restart-resumed.png'),fullPage:true});
    const overview=await request('/strategy-backtest-api/database/runs?limit=100');assert.equal(overview.total,2*strategyCount);integrity();
    // 重启后扩大到14个合成交易日；仍不触碰真实2023—2025长回测。
    await until(()=>page.locator('#db-run-all').isEnabled(),value=>value);await pageRange('2023-01-03','2023-01-20');
    await page.locator('#db-strategy').selectOption('kline_assisted_confirmation');await pageRange('2023-01-03','2023-01-20');await page.locator('#db-run').click();
    await page.locator('#db-run-status').filter({hasText:/^已完成 ·/}).waitFor({timeout:120000});
    await page.locator('#db-save-result').click();await page.locator('#db-save-status').filter({hasText:'已保存'}).waitFor();
    checks.push('6：重启后K线默认5日调仓完成14日合成扩大区间，图表和保存可用；非真实三年业绩');
    await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));await page.screenshot({path:path.join(output,'mobile.png'),fullPage:true});
    // 人为移走一个合成输入，验证页面全部策略中单项失败不阻止其他项。
    const missingId='capital_follow_v0',missing=path.join(root,'outputs/pool-backtest/inputs',missingId,'latest.json');fs.renameSync(missing,missing+'.held');
    const status=await request('/strategy-backtest-api/execution-status'),config=status.strategies.find(row=>row.id==='core_volume_price_trend_v1').defaultConfig;config.period={start:'2023-01-03',end:'2023-01-06',endPolicy:'explicit'};
    const failed=await request('/strategy-backtest-api/batches',{strategyIds:fixture.strategyIds,config});
    const mixed=await until(()=>request('/strategy-backtest-api/batches/'+failed.batchId),row=>row.status==='completed_with_errors');checkStrategies(mixed.items);
    await assert.rejects(auditBatch(mixed),/HISTORICAL_CAPITAL_FLOW_REQUIRED/);
    const succeeded=mixed.items.filter(item=>item.status==='succeeded'&&item.database?.id).length,missingItem=mixed.items.find(item=>item.strategyId===missingId);
    assert.equal(succeeded,strategyCount-1);assert.equal(missingItem.errorCode,'HISTORICAL_CAPITAL_FLOW_REQUIRED');assert.ok(!missingItem.database?.id);
    fs.renameSync(missing+'.held',missing);checks.push(`4/5：单条缺输入真实报错，其余${succeeded}条继续并成功归档，失败项无成功结果`);
    integrity();assert.deepEqual(errors,[]);
    const result={schema:'mquant-local-456-acceptance.v1',checkedAt:new Date().toISOString(),status:'passed',checks,firstRows,secondRows,
      mixedBatch:{total:mixed.items.length,succeeded,failed:mixed.items.length-succeeded},pageErrors:errors,sqliteIntegrity:'ok',syntheticOnly:true,realThreeYearBacktestStartedLocally:false,existingServiceRestarted:false,actualTestProcessRestarted:true,serverDeploymentPerformed:false};
    fs.writeFileSync(path.join(output,'validation.json'),JSON.stringify(result,null,2));progress({status:'passed',checks:checks.length,output});
  }finally{
    if(browser)await browser.close();await stop();
    const database=createResultsDatabase({projectRoot:root});try{const sync=database.sync();fs.writeFileSync(path.join(output,'archive-sync.json'),JSON.stringify(sync,null,2));}finally{database.close();}
    fs.writeFileSync(path.join(output,'server-stderr.log'),stderr.join(''));fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
  }
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
