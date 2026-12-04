const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {chromium}=require(path.join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));

(async()=>{
  const project=path.resolve(__dirname,'..'),platform=path.join(project,'platform/quant-factor-platform');
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mquant-annual-feedback-'));
  const {createLongBacktestService}=await import(pathToFileURL(path.join(platform,'backtest/long-service.mjs')));
  const dataRoot=path.join(temporary,'outputs/long-backtest');fs.mkdirSync(dataRoot,{recursive:true});
  fs.writeFileSync(path.join(dataRoot,'latest-snapshot.json'),JSON.stringify({snapshotId:'a'.repeat(64),sha256:'a'.repeat(64),file:'data.sqlite'}));
  const service=createLongBacktestService({projectRoot:temporary});
  const markup=fs.readFileSync(path.join(platform,'index.html'),'utf8');
  const panel=markup.slice(markup.indexOf('<section id="annual-backtest-panel"'),markup.indexOf('<details class="db-validation-example"'));
  const controls={ready:false,mode:'normal',badModule:false},requests=[],errors=[],checks=[];
  let releasePost;
  const runId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const json=(res,data,status=200)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
  const server=http.createServer(async(req,res)=>{
    try{
      const route=new URL(req.url,'http://localhost').pathname;
      if(route==='/strategy-backtest-api/annual/spec'){
        requests.push({method:req.method,route});
        if(controls.mode==='hang')return;
        if(controls.mode==='auth')return json(res,{error:'unauthorized'},401);
        const spec=service.spec();
        if(controls.ready){spec.canSubmit=true;spec.canRunBacktest=true;spec.submissionBlocker=null;}
        return json(res,spec);
      }
      if(route==='/strategy-backtest-api/annual/runs'&&req.method==='POST'){
        let body='';for await(const part of req)body+=part;
        requests.push({method:req.method,route,body:JSON.parse(body)});
        await new Promise(resolve=>{releasePost=resolve;});
        return json(res,{runId,status:'running'},202);
      }
      if(route===`/strategy-backtest-api/annual/runs/${runId}`)return json(res,{runId,status:'failed',error:'验收测试：年度快照数据库未部署',progress:{phase:'auditing',processed:0,total:727}});
      if(route.startsWith('/strategy-backtest-api/')){requests.push({method:req.method,route});return json(res,{error:'不允许调用其他回测入口'},404);}
      if(route==='/'){
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
        return res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/assets/styles.css"><link rel="stylesheet" href="/assets/data-backtest.css"><main style="padding:12px;max-width:100%">${panel}</main><script src="/assets/annual-backtest-loader.js"></script>`);
      }
      if(controls.badModule&&route==='/assets/annual-backtest.js'){res.writeHead(404,{'Content-Type':'text/javascript'});return res.end('');}
      const file=path.resolve(platform,'.'+route);
      if(!file.startsWith(platform+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile())return json(res,{error:'不存在的测试资源'},404);
      res.writeHead(200,{'Content-Type':route.endsWith('.css')?'text/css':'text/javascript','Cache-Control':'no-store'});res.end(fs.readFileSync(file));
    }catch(error){json(res,{error:error.message},500);}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let browser;
  const output=path.join(project,'outputs/audits/annual-feedback-20261204');fs.mkdirSync(output,{recursive:true});
  try{
    browser=await chromium.launch({headless:true,channel:'msedge'});
    const page=await browser.newPage({viewport:{width:1365,height:1000}});page.on('pageerror',error=>errors.push(error.message));
    const f=name=>page.locator(`[data-annual="${name}"]`);
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await f('message').filter({hasText:'服务器缺少对应的 data.sqlite'}).waitFor();
    assert.equal(await f('run').isDisabled(),true);assert.match(await f('run').getAttribute('title'),/数据库/);
    assert.equal(requests.filter(row=>row.method==='POST').length,0);
    await f('refresh').click();await f('message').filter({hasText:'服务器缺少对应的 data.sqlite'}).waitFor();
    assert.equal(requests.filter(row=>row.method==='POST').length,0);
    await page.screenshot({path:path.join(output,'desktop-missing-snapshot.png'),fullPage:true});
    checks.push('真实后端在仅有清单时禁用按钮并明确提示缺少数据库，刷新状态不启动采集或回测');

    controls.ready=true;await f('refresh').click();await page.waitForFunction(()=>!document.querySelector('[data-annual="run"]').disabled);
    await f('capital').fill('0');await f('run').click();await f('message').filter({hasText:'请检查年份和标记为无效的参数'}).waitFor();
    assert.equal(requests.filter(row=>row.method==='POST').length,0);await f('capital').fill('1000000');
    assert.equal(await f('fractional').inputValue(),'block');await f('fractional').selectOption('floor_with_audit');
    await f('run').click();await f('message').filter({hasText:'正在提交 2023—2025 年度回测'}).waitFor();
    assert.equal(await f('run').isDisabled(),true);assert.match(await f('run').innerText(),/正在提交/);
    assert.equal(await f('capital').isDisabled(),true);
    await page.waitForFunction(()=>document.querySelector('[data-annual="run"]').disabled);
    assert.equal(requests.filter(row=>row.method==='POST').length,1);
    const posted=requests.find(row=>row.method==='POST');assert.equal(posted.route,'/strategy-backtest-api/annual/runs');
    assert.equal(posted.body.corporateActions.fractionalSharePolicy,'floor_with_audit');
    releasePost();
    await f('message').filter({hasText:'年度回测失败：验收测试：年度快照数据库未部署'}).waitFor();
    await f('refresh').click();await f('message').filter({hasText:'年度回测失败：验收测试：年度快照数据库未部署'}).waitFor();
    checks.push('点击后立即显示提交状态并锁定，使用年度接口且仅提交一次，失败原因不会被状态刷新覆盖');
    checks.push('零碎股默认严格保护，仅显式选择后传入带披露的近似参数');
    await page.setViewportSize({width:390,height:844});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    await page.screenshot({path:path.join(output,'mobile-failure-feedback.png'),fullPage:true});

    controls.mode='auth';await f('refresh').click();await f('message').filter({hasText:'登录已失效'}).waitFor();
    assert.equal(await f('run').isDisabled(),true);checks.push('登录失效显示明确原因并禁用运行');
    controls.mode='hang';await f('refresh').click();await f('message').filter({hasText:'请求超时'}).waitFor({timeout:26000});
    assert.equal(await f('run').isDisabled(),true);checks.push('无响应请求在20秒后显示超时，运行入口保持保护');

    controls.mode='normal';controls.badModule=true;await page.reload();
    await f('message').filter({hasText:'年度回测组件加载失败'}).waitFor();
    assert.equal(await f('run').isDisabled(),true);checks.push('年度模块加载失败有可见提示，支持桌面及手机布局');
    assert.deepEqual(errors,[]);
    const summary={scope:'isolated_feedback_and_routes_only_no_real_backtest',checks,errors,posts:requests.filter(row=>row.method==='POST').length};
    fs.writeFileSync(path.join(output,'validation.json'),JSON.stringify(summary,null,2));console.log(JSON.stringify(summary,null,2));
  }finally{
    if(releasePost)releasePost();if(browser)await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    if(!path.resolve(temporary).startsWith(path.resolve(os.tmpdir())+path.sep)||!path.basename(temporary).startsWith('mquant-annual-feedback-'))throw Error('临时目录范围错误');
    fs.rmSync(temporary,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
