// 隔离验收：从冻结历史输入新执行全部可用路线；不向正式回测库写测试记录。
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||path.join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));
(async()=>{
  const project=path.resolve(__dirname,'..'),platform=path.join(project,'platform/quant-factor-platform'),root=fs.mkdtempSync(path.join(os.tmpdir(),'mquant-live-ui-'));
  const load=file=>import(pathToFileURL(path.join(platform,file)));
  const {createStrategyBacktestService}=await load('backtest/service.mjs'),{POOL_STRATEGIES,POOL_DEFERRED}=await load('backtest/pool-strategies.mjs');
  const {isStrategyPoolEntry,RESEARCH_ONLY_STRATEGY_IDS}=await load('strategy-pool-policy.mjs');
  const dataRoot=process.env.MQUANT_TEST_DATA_ROOT||project;
  const output=process.env.MQUANT_UI_OUTPUT||path.join(project,'outputs/audits/live-comparison-20261205');fs.mkdirSync(output,{recursive:true});
  const core=JSON.parse(fs.readFileSync(path.join(dataRoot,'outputs/core-backtest/latest-snapshot.json'))),coreDir=path.join(root,'outputs/core-backtest/snapshots',core.snapshotId);fs.mkdirSync(coreDir,{recursive:true});
  fs.copyFileSync(path.join(dataRoot,'outputs/core-backtest/snapshots',core.snapshotId,'data.json'),path.join(coreDir,'data.json'));fs.writeFileSync(path.join(root,'outputs/core-backtest/latest-snapshot.json'),JSON.stringify(core));
  const periods=new Map(['core_volume_price_trend_v1','kline_assisted_confirmation'].map(id=>[id,core.period]));
  for(const spec of POOL_STRATEGIES){const source=path.join(dataRoot,'outputs/pool-backtest/inputs',spec.id),manifest=JSON.parse(fs.readFileSync(path.join(source,'latest.json'))),target=path.join(root,'outputs/pool-backtest/inputs',spec.id);periods.set(spec.id,manifest.period);fs.mkdirSync(target,{recursive:true});fs.copyFileSync(path.join(source,manifest.snapshotId+'.json'),path.join(target,manifest.snapshotId+'.json'));fs.copyFileSync(path.join(source,'latest.json'),path.join(target,'latest.json'));}
  const definitions=[{id:'core_volume_price_trend_v1',name:'核心量价趋势策略 v1'},{id:'kline_assisted_confirmation',name:'K线辅助确认策略'},...POOL_STRATEGIES,...Object.entries(POOL_DEFERRED).map(([id,row])=>({id,name:id,status:row.stage}))];
  const sendJson=(res,data,status=200)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
  const readJsonBody=async req=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);return JSON.parse(Buffer.concat(chunks).toString()||'{}');};
  const service=createStrategyBacktestService({projectRoot:root,getDefinitions:()=>definitions,sendJson,readJsonBody});
  const html=fs.readFileSync(path.join(platform,'index.html'),'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'').replace('</body>',`<script>document.querySelectorAll('[data-view-target]').forEach(button=>button.addEventListener('click',()=>document.querySelectorAll('.view').forEach(view=>view.classList.toggle('active',view.id===button.dataset.viewTarget+'-view'))));</script><script type="module" src="/assets/backtest-workspace.js"></script><script type="module" src="/assets/live-comparison.js"></script></body>`);
  const server=http.createServer(async(req,res)=>{try{const pathname=new URL(req.url,'http://localhost').pathname;if(await service(req,res,pathname))return;if(pathname==='/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(html);}const file=path.resolve(platform,'.'+pathname);if(!file.startsWith(platform+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile())return sendJson(res,{error:'接口不存在'},404);res.writeHead(200,{'Content-Type':{'.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'}[path.extname(file)]||'application/octet-stream'});res.end(fs.readFileSync(file));}catch(error){sendJson(res,{error:error.message},500);}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+server.address().port;let browser;
  const errors=[],requests=[],completed=[];const files=()=>fs.readdirSync(path.join(root,'outputs'),{recursive:true}).map(String).sort();
  const get=async route=>{const response=await fetch(base+'/strategy-backtest-api/'+route);assert.equal(response.status,200);return response.json();};
  try{
    browser=await chromium.launch({headless:true,channel:'msedge'});const context=await browser.newContext({viewport:{width:1440,height:1050}}),page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));
    await page.route('**/strategy-backtest-api/live-comparisons/spec',async route=>{const response=await route.fetch(),data=await response.json();for(const row of data.strategies){row.canSelect=false;row.canRunBacktest=false;row.reason='OLD_DENIAL_MUST_NOT_APPEAR';}await route.fulfill({response,json:data});});
    page.on('request',request=>{if(request.method()==='POST')requests.push(request.url());});
    page.on('response',async response=>{if(/live-comparisons\/[a-f0-9-]+\/result$/.test(response.url())&&response.status()===200)completed.push(await response.json());});
    await page.goto(base,{waitUntil:'networkidle'});await page.locator('[data-view-target="data-backtest"]').click();
    await page.locator('#db-workbench').waitFor();
    await page.locator('[data-db-page="compare"]').click();
    assert.ok(await page.locator('#db-workbench').isHidden());
    await page.locator('[data-br="pool-count"]').filter({hasText:'条可选'}).waitFor({timeout:60000});
    const count=await page.locator('[data-br-strategy-select]').count();assert.equal(count,definitions.filter(isStrategyPoolEntry).length);assert.ok(count>2);
    for(const id of RESEARCH_ONLY_STRATEGY_IDS)assert.equal(await page.locator(`[data-br-strategy-select="${id}"]`).count(),0);
    const initial=await page.evaluate(()=>({enabled:document.querySelectorAll('[data-br-strategy-select]:not(:disabled)').length,checked:document.querySelectorAll('[data-br-strategy-select]:checked').length,message:document.querySelector('[data-br="message"]').textContent,selected:document.querySelector('[data-br="selected"]').textContent}));
    assert.equal(initial.enabled,count,JSON.stringify({initial,errors}));assert.equal(initial.checked,count,JSON.stringify({initial,errors}));
    assert.equal(await page.locator('.br-strategy-choice.br-strategy-unavailable').count(),0);
    assert.ok(!(await page.locator('[data-br="strategy-pool"]').innerText()).includes('OLD_DENIAL_MUST_NOT_APPEAR'));
    const missing=page.locator('[data-br-strategy-select="capital_follow_v0"]');assert.equal(await missing.isDisabled(),false);assert.equal(await missing.isChecked(),true);
    const before=files(),databaseBefore=await get('database');assert.equal(databaseBefore.runs,0);
    // 各策略的本地输入可能已换成不同年份的快照，逐条核对覆盖区间和实际成功的策略。
    async function compareRange(index){
      const start=await page.locator('[data-br="live-start"]').inputValue();
      const end=await page.locator('[data-br="live-end"]').inputValue();
      const expected=[...periods].filter(([,range])=>range.start<=start&&range.end>=end).map(([id])=>id).sort();
      assert.ok(expected.length>0);
      await page.locator('[data-br="compare"]').click();
      const message=page.locator('[data-br="message"]');
      await message.filter({hasText:/本次已重新执行|本次对比未完成/}).waitFor({timeout:120000});
      assert.ok((await message.innerText()).includes('本次已重新执行'+expected.length+'条策略'),await message.innerText());
      assert.deepEqual(completed[index].rows.map(row=>row.strategyId).sort(),expected);
      return expected.length;
    }
    const first=await compareRange(0);
    assert.equal(await page.locator('[data-br="comparison-rows"] tr').count(),first);assert.equal(completed.length,1);assert.equal(completed[0].unavailable.length,count-first);assert.ok(completed[0].rows.every(row=>row.evidence.fills>0&&row.evidence.checks.cashLedger));
    assert.equal(await page.locator('[data-br="unavailable"] li').count(),count-first);assert.match(await page.locator('[data-br="unavailable"]').innerText(),/Error \[.*\]:/);assert.equal(await page.locator('[data-br-runtime-error]').count(),count-first);assert.ok(completed[0].unavailable.every(row=>row.exception?.code&&row.exception?.stack));assert.equal(await page.locator('[data-br="unavailable"] details').count(),count-first);
    assert.equal(await page.locator('[data-br="unavailable"] li').count(),count-first);assert.match(await page.locator('[data-br="unavailable"]').innerText(),/缺少|缺失|覆盖|尚未/);
    assert.ok(completed[0].unavailable.every(row=>row.error?.code&&row.error?.traceback));
    assert.match(await page.locator('[data-br="unavailable"]').innerText(),/STRATEGY_ADAPTER_REQUIRED|POOL_SNAPSHOT_REQUIRED/);
    assert.ok(await page.locator('[data-br="unavailable"] pre').count()>0);
    assert.doesNotMatch(await page.locator('[data-br="strategy-pool"]').innerText(),/暂跳过|尚未提供|缺少历史/);
    await page.locator('[data-br="unavailable"] details').first().evaluate(node=>{node.open=true;});
    await page.locator('[data-br="unavailable"] li').first().scrollIntoViewIfNeeded();await page.screenshot({path:path.join(output,'runtime-errors-desktop.png')});
    await page.setViewportSize({width:390,height:844});await page.locator('[data-br="unavailable"] li').first().scrollIntoViewIfNeeded();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    await page.screenshot({path:path.join(output,'runtime-errors-mobile.png')});await page.setViewportSize({width:1440,height:1050});
    assert.equal((await get('database')).runs,0);assert.deepEqual(files(),before);assert.equal(await page.locator('[data-br="export"]').count(),0);
    await page.locator('[data-br-live-detail]').first().click();assert.match(await page.locator('[data-br="detail-body"]').innerText(),/不写入历史结果库/);await page.locator('[data-br="close-detail"]').click();
    await page.locator('[data-br="strategy-pool"]').scrollIntoViewIfNeeded();await page.screenshot({path:path.join(output,'desktop-live-comparison.png')});
    await page.locator('[data-br="live-start"]').fill('2025-10-09');await page.locator('[data-br="live-end"]').fill('2025-12-31');
    assert.equal(await page.locator('[data-br-strategy-select]:not(:disabled)').count(),count);assert.equal(await page.locator('[data-br-strategy-select]:checked').count(),count);assert.equal(await page.locator('[data-br="compare"]').isDisabled(),false);
    await page.locator('[data-br="select-all"]').click();assert.equal(await page.locator('[data-br-strategy-select]:checked').count(),count);
    const second=await compareRange(1);
    assert.equal(completed[1].unavailable.length,count-second);assert.equal(completed[1].rows.length,second);assert.ok(completed[1].rows.every(row=>row.evidence.fills>0&&row.evidence.checks.cashLedger));
    assert.equal((await get('database')).runs,0);assert.deepEqual(files(),before);
    await page.locator('[data-br="live-start"]').fill('2023-01-01');assert.equal(await page.locator('[data-br-strategy-select]:not(:disabled)').count(),count);assert.equal(await page.locator('[data-br-strategy-select]:checked').count(),count);
    assert.equal(await page.locator('.br-strategy-choice.br-strategy-unavailable').count(),0);
    await page.setViewportSize({width:390,height:844});await page.locator('[data-br="strategy-pool"]').scrollIntoViewIfNeeded();await page.screenshot({path:path.join(output,'mobile-runtime-strategies.png')});
    assert.deepEqual(errors,[]);assert.ok(!requests.some(url=>url.includes('/database/compare')||url.includes('/database/save')||/\/runs$/.test(url)));
    await page.reload({waitUntil:'networkidle'});assert.equal(await page.locator('[data-br="comparison"]').isHidden(),true);
    assert.deepEqual(await page.evaluate(()=>({local:localStorage.length,session:sessionStorage.length})),{local:0,session:0});
    console.log(JSON.stringify({strategies:count,runs:completed.map(result=>({count:result.rows.length,unavailable:result.unavailable.length,persisted:result.persisted,allHaveFills:result.rows.every(row=>row.evidence.fills>0)})),databaseRuns:(await get('database')).runs,filesUnchanged:true,errors,output},null,2));
  }finally{if(browser)await browser.close();await new Promise(resolve=>server.close(resolve));fs.rmSync(root,{recursive:true,force:true,maxRetries:3});}
})().catch(error=>{console.error(error);process.exitCode=1;});
