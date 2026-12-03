const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {chromium}=require(path.join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));
(async()=>{
  const root=path.resolve(__dirname,'..'),platform=path.join(root,'platform/quant-factor-platform');
  const {createStrategyBacktestService}=await import(pathToFileURL(path.join(platform,'backtest/service.mjs')));
  const handler=createStrategyBacktestService({projectRoot:root,getLiveStrategies:()=>[],getDefinitions:()=>[],
    sendJson:(res,value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));},
    readJsonBody:async req=>{let text='';for await(const chunk of req)text+=chunk;return JSON.parse(text||'{}');}});
  const markup=fs.readFileSync(path.join(platform,'index.html'),'utf8');
  const panel=markup.slice(markup.indexOf('<section id="annual-backtest-panel"'),markup.indexOf('<details class="db-validation-example"'));
  const server=http.createServer(async(req,res)=>{try{
    const route=new URL(req.url,'http://localhost').pathname;
    if(await handler(req,res,route))return;
    if(route==='/'){res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/assets/data-backtest.css"><main style="max-width:100%;padding:12px">'+panel+'</main><script type="module" src="/assets/annual-backtest.js"></script>');return;}
    if(route.startsWith('/assets/')&&!route.includes('..')){const file=path.join(platform,route);res.writeHead(200,{'Content-Type':route.endsWith('.js')?'text/javascript':'text/css'});res.end(fs.readFileSync(file));return;}
    res.writeHead(404);res.end();
  }catch(e){res.writeHead(500);res.end(e.message);}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url=process.env.M_QUANT_ANNUAL_URL||'http://127.0.0.1:'+server.address().port;
  const executablePath=[chromium.executablePath(),'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p=>fs.existsSync(p));
  const browser=await chromium.launch({headless:true,executablePath});
  try{
    const page=await browser.newPage({viewport:{width:1440,height:1100}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
    await page.goto(url);if(await page.locator('[data-view-target="data-backtest"]').count())await page.locator('[data-view-target="data-backtest"]').click();await page.waitForFunction(()=>document.querySelector('[data-annual="readiness"]').textContent.includes('目标'));
    assert.equal(await page.locator('[data-annual="start"]').inputValue(),'2023');assert.equal(await page.locator('[data-annual="end"]').inputValue(),'2025');
    assert.equal(await page.locator('[data-annual="run"]').isDisabled(),true);assert.equal(await page.locator('[data-annual="result"]').isHidden(),true);
    assert.match(await page.locator('[data-annual="pipeline"]').textContent(),/深交所官方简称变更/);
    assert.match(await page.locator('[data-annual="pipeline"]').textContent(),/5596|5,596/);
    assert.match(await page.locator('[data-annual="pipeline"]').textContent(),/新旧代码核验完成/);
    assert.match(await page.locator('[data-annual="pipeline"]').textContent(),/未确认生效日0组/);
    assert.ok(!(await page.locator('[data-annual="blockers"]').textContent()).includes('248组待核验'));
    assert.ok(await page.locator('[data-annual="blockers"] li').count()>0);
    if((await page.request.get(url+'/strategy-backtest-api/annual/spec')).ok()){
      const current=await (await page.request.get(url+'/strategy-backtest-api/annual/spec')).json();
      if(current.pipeline?.stVerification?.status==='passed')assert.match(await page.locator('[data-annual="pipeline"]').textContent(),/历史ST专项验收通过/);
      if(current.pipeline?.components?.results?.benchmark?.status==='passed'){
        assert.match(await page.locator('[data-annual="pipeline"]').textContent(),/三组件复用进度/);
        assert.match(await page.locator('[data-annual="pipeline"]').textContent(),/728条双源逐日核验/);
        assert.ok(!(await page.locator('[data-annual="blockers"]').textContent()).includes('完整三年的沪深300基准尚未通过'));
      }

    }
    const blocked=await page.request.post(url+'/strategy-backtest-api/annual/runs',{data:{}});assert.equal(blocked.status(),409);
    assert.match((await blocked.json()).error,/年度数据未就绪/);
    const rejected=await page.request.post(url+'/strategy-backtest-api/annual/prepare',{data:{startYear:2025,endYear:2023}});assert.equal(rejected.status(),409);
    const cross=await page.request.post(url+'/strategy-backtest-api/annual/runs',{data:{},headers:{Origin:'https://outside.invalid'}});assert.equal(cross.status(),403);
    const folder=path.join(root,'outputs/audits/annual-components-20261203');fs.mkdirSync(folder,{recursive:true});
    await page.locator('#annual-backtest-panel').screenshot({path:path.join(folder,'desktop.png')});
    await page.setViewportSize({width:390,height:844});await page.locator('#annual-backtest-panel').screenshot({path:path.join(folder,'mobile.png')});
    const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth);assert.equal(overflow,false);assert.deepEqual(errors,[]);
    const result={status:'passed',defaults:'2023—2025 / all_a',realSnapshotReady:false,readinessRendered:true,missingEvidenceVisible:true,
      unavailableReturnsHidden:true,missingDataReturns409:true,crossOriginRejected:true,desktop:true,mobile:true,overflow,errors};
    fs.writeFileSync(path.join(folder,'browser-validation.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
  }finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
})().catch(e=>{console.error(e);process.exitCode=1;});
