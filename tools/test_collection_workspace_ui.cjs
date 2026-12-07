// Read the local application, intercept configuration mutations, and verify the six-module workspace.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {chromium}=require('playwright');

(async()=>{
  const root=path.resolve(__dirname,'..'),platform=path.join(root,'platform/quant-factor-platform');
  const out=process.env.M_QUANT_UI_OUT||path.join(root,'outputs/live-market-data/qa/collection-workspace-browser');fs.mkdirSync(out,{recursive:true});
  const base=process.env.M_QUANT_UI_URL||'http://127.0.0.1:5555';
  const executablePath=process.env.M_QUANT_BROWSER_PATH||['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Google/Chrome/Application/chrome.exe',chromium.executablePath()].find(p=>fs.existsSync(p));
  const browser=await chromium.launch({headless:true,executablePath});
  const context=await browser.newContext({viewport:{width:1560,height:1050}}),page=await context.newPage(),errors=[],posts=[];
  page.on('pageerror',error=>errors.push({message:error.message,stack:error.stack}));
  const source=fs.readFileSync(path.join(platform,'server.mjs'),'utf8');
  const key=process.env.MQUANT_ACCESS_KEY||source.match(/const accessKey = process\.env\.MQUANT_ACCESS_KEY \|\| '([^']+)'/)[1];
  assert.equal((await context.request.post(base+'/auth/login',{data:{key}})).status(),200);
  let fixtureLibrary=await(await context.request.get(base+'/market-data-api/stock-library')).json(),mockLibrary=false;
  const {validateStocks}=await import(pathToFileURL(path.join(platform,'stock-library.mjs')));
  await context.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url());if(url.origin!==base)return route.continue();
    if(request.method()==='GET'){
      if(mockLibrary&&url.pathname==='/market-data-api/stock-library')return route.fulfill({json:fixtureLibrary});
      return route.continue();
    }
    if(url.pathname==='/auth/login')return route.continue();
    const body=request.postDataJSON();posts.push({path:url.pathname,action:body?.action});
    if(url.pathname==='/market-data-api/stock-library'&&['preview','save'].includes(body?.action)){
      assert.equal(body.expected_version,fixtureLibrary.version);
      const stocks=validateStocks(body.stocks),old=new Map(fixtureLibrary.stocks.map(row=>[row.code,row]));
      const changes=stocks.flatMap(row=>{const before=old.get(row.code),fields=['name','daily','quote','minute','audit','priority'].filter(k=>before?.[k]!==row[k]);return fields.length?[{code:row.code,name:row.name,fields,before,after:row}]:[];});
      if(body.action==='preview')return route.fulfill({json:{stocks,changes,next_version:fixtureLibrary.version+1,counts:Object.fromEntries(['daily','quote','minute','audit'].map(k=>[k,stocks.filter(row=>row[k]).length]))}});
      mockLibrary=true;fixtureLibrary={...fixtureLibrary,version:fixtureLibrary.version+1,stocks};return route.fulfill({json:{changed:true}});
    }
    return route.fulfill({status:409,json:{error:'UI verification blocks real data and account mutations.'}});
  });
  const go=async(view,section)=>{await page.goto(base+'/#data-collection/'+view+'/'+section);await page.waitForFunction(([view,section])=>{const active=document.querySelector('[data-collection-pane="'+view+'"]');const leaf=document.querySelector('[data-collection-leaf="'+view+'/'+section+'"]');return !!active&&!active.hidden&&!!leaf&&!leaf.hidden;},[view,section]);};
  const screenshot=async name=>page.locator('#data-collection-view').screenshot({path:path.join(out,name+'.png')});
  const frameMode=async mode=>page.waitForFunction(mode=>{
    const doc=document.querySelector('#collection-market-center-frame')?.contentDocument;
    const target={registry:'masterTable',collector:'collectionState',consumers:'consumerTable',quotes:'quoteTable',batches:'batchTable'}[mode];
    return doc?.body?.dataset.centerSection===mode&&!!doc.getElementById(target)?.textContent.trim()&&!doc.getElementById('message')?.textContent.includes('读取中心状态');
  },mode);
  try{
    await go('overview','overview');await page.waitForFunction(()=>document.querySelector('[data-expansion="pool"]').textContent.includes('只'));
    assert.deepEqual(await page.locator('[data-collection-target]').allTextContents(),['数据总览','采集配置','采集任务','数据目录','质量检查','行情查看']);
    await screenshot('overview-desktop');
    await go('config','stocks');await page.waitForFunction(()=>document.querySelector('[data-stock-library="rows"]').children.length===50);
    const dailyFocus=await page.locator('#data-collection-view').evaluate(node=>node.classList.contains('daily-first'));
    const metrics=await page.locator('.stock-config-table').evaluate(table=>({font:parseFloat(getComputedStyle(table).fontSize),rowHeight:table.tBodies[0].rows[0].getBoundingClientRect().height,inputHeight:table.querySelector('input[type=text]').getBoundingClientRect().height,observationHeaderWidth:table.tHead.rows[0].cells[2].getBoundingClientRect().width,scrollHeight:table.parentElement.clientHeight,rows:table.tBodies[0].rows.length}));
    assert.ok(metrics.font>=12&&metrics.font<=14);assert.ok(metrics.rowHeight<=48&&metrics.rowHeight>=34);assert.ok(metrics.inputHeight<=32);assert.ok(metrics.observationHeaderWidth>=64);assert.ok(metrics.scrollHeight<=482);assert.equal(metrics.rows,50);
    assert.equal(await page.locator('[data-stock-library="prepare"]').isVisible(),false);
    assert.equal(await page.locator('[data-stock-library="review-gaps"]').isVisible(),false);
    await screenshot('stocks-desktop');
    await page.locator('[data-stock-library="search"]').fill('920892');await page.waitForFunction(()=>document.querySelector('[data-stock-library="rows"]').children.length===1);
    if(dailyFocus){assert.equal(await page.locator('[data-stock-library="rows"] input[type=checkbox]').first().isDisabled(),false);for(const index of [1,2,3])assert.equal(await page.locator('[data-stock-library="rows"] input[type=checkbox]').nth(index).isDisabled(),true);}
    else assert.match(await page.locator('[data-stock-library="rows"]').textContent(),/本表旧通道未适配/);
    await page.getByRole('button',{name:'查看920892 广咨国际的数据明细'}).click();await page.waitForFunction(()=>!document.querySelector('[data-stock-library="detail-daily"]').textContent.includes('读取全市场'));
    assert.match(await page.locator('[data-stock-library="detail-daily"]').textContent(),/发布回执|历史文件/);
    await page.locator('[data-stock-library="detail-close"]').click();await screenshot('stocks-beijing');
    await go('tasks','history');assert.equal(await page.locator('[data-stock-library="prepare"]').isVisible(),true);assert.equal(await page.locator('[data-history="backfill-resume"]').isVisible(),true);
    await go('quality','daily');await page.waitForFunction(()=>!document.querySelector('[data-workspace="quality-rows"]').textContent.includes('读取中'));
    const issues=await page.locator('[data-workspace="quality-rows"] tr').count();assert.ok(issues>0);assert.doesNotMatch(await page.locator('[data-workspace="quality-rows"]').textContent(),/undefined|NaN/);await screenshot('quality-desktop');
    await go('quality','gaps');assert.equal(await page.locator('[data-stock-library="review-gaps"]').isVisible(),true);
    await go('assets','publication');await frameMode('consumers');assert.equal(await page.locator('[data-source-control="fetch"]').isVisible(),false);await screenshot('publication-desktop');
    await go('config','directory');await frameMode('registry');
    await go('charts','quotes');await frameMode('quotes');await screenshot('quotes-desktop');
    await go('tasks','intraday');await frameMode('collector');
    await go('tasks','records');await frameMode('batches');
    await go('tasks','manual');assert.equal(await page.locator('[data-source-control="fetch"]').isVisible(),true);assert.equal(await page.locator('[data-sources="probe"]').isVisible(),true);
    for(const old of ['stocks','sources','history','monitor','daily','market-center','quality','charts']){
      await page.goto(base+'/#data-collection/'+old);await page.waitForTimeout(80);
      assert.equal(await page.locator('[data-collection-pane]:not([hidden])').count(),1);
      assert.equal(await page.locator('[data-collection-leaf]:not([hidden])').count(),1);
    }
    await go('config','stocks');await page.locator('[data-stock-library="search"]').fill('600519');
    await page.waitForFunction(()=>document.querySelector('[data-stock-library="rows"]').children.length===1);
    const box=page.locator('[data-stock-library="rows"] input[type=checkbox]').first(),original=await box.isChecked();await box.setChecked(!original);
    assert.equal(await page.locator('[data-stock-library="apply"]').isDisabled(),true);assert.match(await page.locator('[data-stock-library="message"]').textContent(),/未保存/);
    await page.locator('[data-collection-target="quality"]').click();await page.locator('[data-collection-target="config"]').click();assert.equal(await box.isChecked(),!original);
    await page.locator('[data-stock-library="preview"]').click();await page.waitForFunction(()=>!document.querySelector('[data-stock-library="apply"]').disabled);await page.locator('[data-stock-library="apply"]').click();
    await page.waitForFunction(()=>document.querySelector('[data-stock-library="message"]').textContent.includes('已保存，新配置'));
    assert.deepEqual(posts.filter(row=>row.path==='/market-data-api/stock-library').map(row=>row.action),['preview','save']);
    assert.equal(posts.filter(row=>row.path!=='/market-data-api/stock-library').length,0);
    mockLibrary=false;await page.locator('[data-stock-library="reload"]').click();await page.waitForTimeout(150);
    const {collectionSections}=await import(pathToFileURL(path.join(platform,'assets/collection-model.js')));
    const subpages=[];
    for(const [view,sections]of Object.entries(collectionSections))for(const section of sections){
      await go(view,section);await page.waitForTimeout(200);
      assert.equal(await page.locator('[data-collection-leaf]:not([hidden])').count(),1);
      assert.ok(await page.locator(`[data-collection-leaf="${view}/${section}"]`).isVisible());
      const mode={'config/directory':'registry','tasks/intraday':'collector','tasks/records':'batches','assets/publication':'consumers','charts/quotes':'quotes'}[view+'/'+section];
      if(mode)await frameMode(mode);
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),view+'/'+section);
      subpages.push(view+'/'+section);
      if(['config/plans','assets/inventory','quality/minute','charts/charts'].includes(view+'/'+section))await screenshot(view+'-'+section+'-desktop');
    }
    const responsive=[];
    for(const width of [1100,768,390]){
      await page.setViewportSize({width,height:900});await go('config','stocks');
      const layout=await page.evaluate(()=>({viewport:innerWidth,document:document.documentElement.scrollWidth,tableScroll:document.querySelector('.stock-config-table').parentElement.scrollWidth,tableClient:document.querySelector('.stock-config-table').parentElement.clientWidth}));
      assert.ok(layout.document<=width+1,JSON.stringify(layout));responsive.push(layout);if(width===390)await screenshot('stocks-mobile');
      await go('overview','overview');assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));if(width===390)await screenshot('overview-mobile');
    }
    assert.deepEqual(errors,[]);
    const report={ok:true,metrics,responsive,subpages,legacyRoutes:8,qualityRows:issues,stockDetail:true,draftRetainedAcrossModules:true,previewBeforeSave:true,configurationWritesIntercepted:true,realCollectionStarts:0,realAccountWrites:0,embeddedSections:['registry','collector','consumers','quotes','batches'],errors};
    fs.writeFileSync(path.join(out,'browser-validation.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
  }catch(error){await page.screenshot({path:path.join(out,'browser-failure.png'),fullPage:true}).catch(()=>{});fs.writeFileSync(path.join(out,'browser-errors.json'),JSON.stringify({error:error.message,stack:error.stack,errors,posts,url:page.url()},null,2));throw error;}
  finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
