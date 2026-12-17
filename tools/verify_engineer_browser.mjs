// 供隔离测试入口调用。仅挂载正式工程师与回测页面模块，导航和模型使用测试夹具。
import {createRequire} from 'node:module';
import {readFileSync,existsSync,statSync} from 'node:fs';
import {resolve,join,extname,sep} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {pythonProduct} from './platform/quant-factor-platform/tests/fixtures/python-strategy-fixture.mjs';
import {createGeneratorFixture} from './platform/quant-factor-platform/tests/fixtures/quant-engineer-generator-fixture.mjs';

export function createBrowserProbe(database,sendJson,readJsonBody){
  const generator=createGeneratorFixture({database});
  const platform=resolve('platform/quant-factor-platform');
  const html=readFileSync(join(platform,'index.html'),'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'').replace(
    '</body>', '<script>document.querySelectorAll("[data-view-target]").forEach(b=>b.addEventListener("click",()=>{const name=b.dataset.viewTarget;document.querySelectorAll(".view").forEach(v=>v.classList.toggle("active",v.id===name+"-view"));window.dispatchEvent(new CustomEvent("platform:viewchange",{detail:{view:name}}));}));</script><script type="module" src="/assets/quant-engineer.js"></script><script type="module" src="/assets/data-backtest.js"></script></body>');
  async function route(req,res,path){
    const ok=(value,code=200)=>{sendJson(res,value,code);return true;};
    if(path==='/'){
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(html);return true;
    }
    if(path.startsWith('/assets/')){
      const target=resolve(platform,'.'+path);
      const mime={'.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.json':'application/json'}[extname(target)];
      if(target.startsWith(platform+sep)&&mime&&existsSync(target)&&statSync(target).isFile()){
        res.writeHead(200,{'Content-Type':mime});res.end(readFileSync(target));return true;
      }
      return ok({},404);
    }
    if(path==='/quant-engineer-api/status')return ok({configured:true,model:'fixture-model'});
    if(path==='/quant-engineer-api/analyze/start'&&req.method==='POST')return ok(generator.startJob(await readJsonBody(req)),202);
    if(path.startsWith('/quant-engineer-api/analyze/jobs/'))return ok(generator.getJob(path.split('/').pop()));
    if(path==='/quant-engineer-api/overview')return ok(database.overview());
    if(path==='/quant-engineer-api/documents'&&req.method==='GET')return ok(database.list('documents'));
    if(path==='/quant-engineer-api/documents'&&req.method==='POST')return ok(database.saveDocument(await readJsonBody(req)),201);
    if(path==='/quant-engineer-api/analyses'&&req.method==='POST')return ok(database.saveAnalysis(await readJsonBody(req)),201);
    if(path.startsWith('/quant-engineer-api/documents/'))return ok(database.getDocument(path.split('/').pop()));
    if(path.startsWith('/quant-engineer-api/analyses/'))return ok(database.getAnalysis(path.split('/').pop()));
    return false;
  }
  async function run(base,cases,request){
    const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE);
    const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?
      {executablePath:process.env.BROWSER_EXECUTABLE}:{channel:'msedge'})});
    const results=[];
    try{
      for(const sample of cases){
        const marker=randomUUID().replaceAll('-','');
        const proposal=pythonProduct(sample.source,'from_ui_'+marker);
        generator.controls.reply={strategy_products:[proposal]};
        const page=await browser.newPage({viewport:{width:1460,height:1024},serviceWorkers:'block'});
        page.setDefaultTimeout(12000);
        await page.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
        const errors=[];
        page.on('response',response=>{if(response.status()>=400 && response.url().includes('-api/'))console.log(response.status(),response.url());});
        page.on('pageerror',err=>errors.push(err.message));
        try{
          await page.goto(base,{waitUntil:'networkidle'});
          await page.locator('[data-view-target="quant-engineer"]').click();
          await page.locator('#quant-engineer-material').fill('合成日线策略测试 '+marker+' '+sample.source);
          const before=database.listPoolStrategies().length;
          await page.locator('#quant-engineer-analyze').click();
          await page.locator('#quant-engineer-add-to-pool:enabled').waitFor();
          assert.equal(database.listPoolStrategies().length,before);
          const product=database.listStrategyProducts().find(p=>p.definition.id===proposal.id);
          assert.equal(product.definition.implementation.code,sample.source);
          await page.locator('#quant-engineer-add-to-pool').click();
          const button=page.locator('#quant-engineer-products [data-product-open-pool="qe_'+product.id+'"]');
          await button.waitFor();
          assert.equal(database.listPoolStrategies().length,before+1);
          const id=await button.getAttribute('data-product-open-pool');
          await button.click();
          await page.waitForFunction(id=>document.querySelector('#db-strategy').value===id,id);
          const defaults=await page.locator('#db-form').evaluate(form=>Object.fromEntries(new FormData(form)));
          assert.deepEqual([defaults.universe,defaults.start,defaults.end],['all_a','2023-01-01','2025-12-31']);
          assert.equal(await page.locator('#db-end-policy').inputValue(),'explicit');
          if(process.env.PROBE_PREFLIGHT){
            await page.locator('#db-preflight').filter({hasText:/输入静态检查通过.*727 个交易日/}).waitFor({timeout:15000});
          }
          const sent=page.waitForResponse(resp=>new URL(resp.url()).pathname==='/strategy-backtest-api/runs'&&resp.request().method()==='POST');
          await page.locator('#db-run').click();
          const response=await sent, job=await response.json();
          assert.equal(response.status(),202,JSON.stringify(job).slice(0,350));
          assert.equal(job.strategyId,id);
          assert.equal(job.config.period.start,'2023-01-01');
          assert.equal(job.config.period.end,'2025-12-31');
          await page.locator('#db-actual-range').filter({hasText:/2023.*2025-12-31（727交易日）/}).waitFor({timeout:45000});
          const display=await page.locator('#db-actual-range').innerText();
          const report=await request('database/runs/'+encodeURIComponent('core:'+job.runId)+'/report');
          assert.equal(report.strategy.id,id);
          assert.equal(report.provenance.sourceSha256,createHash('sha256').update(sample.source).digest('hex'));
          assert.equal(report.observations,727);
          assert.equal(report.fills[0].quantity,sample.quantity);
          assert.equal(report.fills[0].code,sample.security.slice(-6));
          assert.deepEqual(errors,[]);
          results.push({tag:sample.tag,strategyId:id,runId:job.runId,sourceSha256:report.provenance.sourceSha256,
            generated:true,confirmedInUi:true,selectedMatchingId:true,defaultRange:[defaults.start,defaults.end],
            defaultUniverse:defaults.universe,formEdited:false,automaticPreflight:!!process.env.PROBE_PREFLIGHT,
            display,observations:report.observations,reportReadback:true});
          console.log('浏览器',sample.tag,display);
        }catch(error){
          console.error('页面诊断',errors,await page.locator('#quant-engineer-input-status').textContent(),
            await page.locator('#db-message').textContent(),await page.locator('#db-run-status').textContent());
          throw error;
        }finally{await page.close();}
      }
    }finally{await browser.close();}
    return results;
  }
  return {route,run};
}
