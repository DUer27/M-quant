// 默认只读。--submit 才启动新任务，--api 可在没有浏览器的服务器上执行。
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {parseArgs,parseEnv}=require('node:util');
const {randomUUID,createHash}=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');
const root=path.resolve(__dirname,'..');
const output=process.env.MQUANT_UI_OUTPUT||path.join(root,'outputs/audits/three-year-batch-acceptance');
const report={schema:'mquant-three-year-batch-acceptance.v1',status:'running',startedAt:new Date().toISOString(),pageErrors:[]};
const file=path.join(output,Date.now()+'-'+randomUUID()+'.json');
function save(){
  fs.mkdirSync(output,{recursive:true});
  fs.writeFileSync(file+'.tmp',JSON.stringify(report,null,2));fs.renameSync(file+'.tmp',file);
}
function accessKey(url){
  if(process.env.MQUANT_ACCESS_KEY)return process.env.MQUANT_ACCESS_KEY;
  if(!['localhost','127.0.0.1','[::1]'].includes(url.hostname))return;
  for(const name of ['.env.local','.env']){
    const env=path.join(root,'platform/quant-factor-platform',name);
    if(fs.existsSync(env)){const key=parseEnv(fs.readFileSync(env,'utf8')).MQUANT_ACCESS_KEY;if(key)return key;}
  }
}

async function main(){
  const {FULL,SMALL,auditThreeYearBatch,preflightBatch,batchScope,checkPair}=await import('./three_year_batch_acceptance.mjs');
  const {values:args}=parseArgs({options:{full:{type:'boolean'},small:{type:'boolean'},fractional:{type:'string'},'batch-id':{type:'string'},
    api:{type:'boolean'},submit:{type:'boolean'},'ready-14':{type:'boolean'},'original-16':{type:'boolean'},'low-memory':{type:'boolean'},
    'small-batch-id':{type:'string'},'repeat-after':{type:'string'},'timeout-ms':{type:'string'}}});
  assert.ok(!args.full||!args.small,'请指定一种区间');
  const ready14=!!args['ready-14'],verify=Object.hasOwn(args,'batch-id'),pageMode=args.submit&&!args.api;
  const original16=!!args['original-16'],lowMemory=!!args['low-memory'];
  const scope=batchScope({ready14,original16,lowMemory});
  if(lowMemory)report.lowMemory=true;
  assert.ok(!scope.fixed||!pageMode,'--'+scope.name+' 只能通过 --api 提交，页面全选会包含其他策略');
  report.scope=scope.name;
  const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
  for(const name of ['batch-id','small-batch-id','repeat-after'])if(Object.hasOwn(args,name))assert.match(args[name],uuid,'批次 ID 无效');
  assert.ok(!verify||(!args.submit&&(original16||!args['small-batch-id'])&&!args['repeat-after']),'--batch-id 仅用于只读复验');
  assert.ok(!args['small-batch-id']||args.full,'短测凭据仅用于全期预检和提交');
  assert.ok(!args['repeat-after']||args.submit,'重测必须显式指定 --submit');
  const timeout=Number(args['timeout-ms']??7200000);
  assert.ok(Number.isSafeInteger(timeout)&&timeout>0,'等待时限须为正整数毫秒');
  const expected={...(args.full?FULL:SMALL),fractionalSharePolicy:args.fractional??(args.full?'floor_with_audit':'block')};
  assert.ok(['block','floor_with_audit'].includes(expected.fractionalSharePolicy),'零碎股参数无效');
  const url=new URL(process.env.MQUANT_SMOKE_URL||'http://127.0.0.1:5555'),base=url.origin;
  assert.ok(['https:','http:'].includes(url.protocol)&&url.pathname==='/'&&!url.username&&!url.password&&!url.search&&!url.hash,'平台地址只接受协议、主机与端口');
  const api='/strategy-backtest-api/',key=accessKey(url);
  Object.assign(report,{base,mode:verify?'verify_existing':!args.submit?'preflight':pageMode?'page_submit':'api_submit',expected,batchId:args['batch-id'],smallBatchId:args['small-batch-id']});save();
  let browser,context,page,submission,catalog,inventory,cookie,plan;
  async function request(route){
    if(context){
      const res=await context.request.get(base+route,{timeout:120000,maxRedirects:0});
      try{assert.equal(res.status(),200,route+' HTTP '+res.status());return await res.json();}
      finally{await res.dispose();}
    }
    const res=await fetch(base+route,{headers:cookie?{cookie}:{},redirect:'error',signal:AbortSignal.timeout(120000)});
    assert.equal(res.status,200,route+' HTTP '+res.status);
    if(route.endsWith('/export')){
      const hash=createHash('sha256');
      for await(const chunk of res.body)hash.update(chunk);
      return hash.digest('hex');
    }
    return res.json();
  }
  try{
    if(!pageMode){
      if(key){
        const login=await fetch(base+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key}),redirect:'error',signal:AbortSignal.timeout(30000)});
        assert.equal(login.status,200,'登录失败');cookie=login.headers.get('set-cookie')?.split(';')[0];
      }
    }else{
      const {chromium}=require(process.env.PLAYWRIGHT_MODULE||path.join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));
      browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:process.platform==='win32'?{channel:'msedge'}:{})});
      context=await browser.newContext({viewport:{width:1440,height:1000}});
      if(key){
        const login=await context.request.post(base+'/auth/login',{data:{key},maxRedirects:0});
        assert.equal(login.status(),200,'登录失败');
      }
    }
    if(!verify){
      plan=await preflightBatch({request,expected,smallBatchId:args['small-batch-id'],repeatAfter:args['repeat-after'],submit:args.submit,ready14,original16,lowMemory});
      ({catalog,inventory}=plan);report.preflight=plan.summary;save();
      if(!args.submit){report.status='preflight_passed';console.log(JSON.stringify(plan.summary));return;}
    }
    let receipt;
    if(pageMode){
      const ids=report.preflight.strategyIds;
      page=await context.newPage();page.setDefaultTimeout(120000);
      page.on('pageerror',error=>report.pageErrors.push(error.message));
      const isSubmission=req=>req.method()==='POST'&&req.url()===base+api+'batches';
      report.posts=0;page.on('request',req=>{if(isSubmission(req))report.posts++;});
      await page.goto(base+'/#data-backtest',{waitUntil:'domcontentloaded'});
      const field=id=>page.locator('#db-'+id);
      await page.locator('#data-backtest-view.active #db-fields:not([disabled])').waitFor();
      const options=await field('strategy').locator('option').evaluateAll(rows=>rows.map(row=>row.value));
      assert.deepEqual(options.sort(),ids,'页面策略与服务端目录不符');
      await field('strategy').selectOption('core_volume_price_trend_v1');
      await field('start').fill(expected.start);await field('end-policy').selectOption('explicit');await field('end').fill(expected.end);
      await field('fractional').evaluate(node=>{for(let p=node.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;});
      await field('fractional').selectOption(expected.fractionalSharePolicy);
      const [response]=await Promise.all([page.waitForResponse(res=>isSubmission(res.request())),field('run-all').click()]);
      submission=response.request().postDataJSON();
      receipt=await response.json();
      assert.equal(response.status(),202,receipt.error||'批次未受理');
    }else if(args.submit){
      submission=plan.submission;
      report.submission=submission;report.posts=1;save();
      // 创建接口没有幂等键。即使 POST 超时也不重发，保留提交记录供平台核对。
      let response;
      try{
        response=await fetch(base+api+'batches',{method:'POST',headers:{'Content-Type':'application/json',...(cookie?{cookie}:{})},
          body:JSON.stringify(submission),redirect:'error',signal:AbortSignal.timeout(120000)});
        receipt=await response.json();
      }catch{throw Error('提交结果未确认，请核对服务端批次清单，切勿重复提交');}
      assert.equal(response.status,202,receipt.error||'批次未受理');
    }
    if(args.submit){
      assert.match(receipt.batchId,uuid,'批次 ID 缺失');
      Object.assign(report,{batchId:receipt.batchId,submission,concurrency:receipt.concurrency});save();
      console.log(JSON.stringify({batchId:report.batchId,file}));
      if(scope.fixed)assert.equal(receipt.concurrency,1,'服务未确认单并发，请核对已受理批次，勿重复提交');
      const deadline=Date.now()+timeout;
      for(;;){
        const state=await request(api+'batches/'+report.batchId);
        assert.equal(state.batchId,report.batchId,'返回了其他批次');
        if(!['queued','running'].includes(state.status))break;
        if(Date.now()>=deadline)throw Error('等待批次超时，服务器任务可能仍在运行，请用 --batch-id='+report.batchId+' 复验');
        await delay(Math.min(3000,deadline-Date.now()));
      }
    }
    report.verified=await auditThreeYearBatch({request,batchId:report.batchId,expected,submission,catalog,inventory,rejectSynthetic:true,ready14,original16,lowMemory});
    if(original16&&args.full){
      report.pairVerified=false;
      if(report.smallBatchId){
        assert.notEqual(report.smallBatchId,report.batchId,'短测与全期 ID 相同');
        if(verify){
          const small=await request(api+'batches/'+report.smallBatchId);
          const policy=small.items[0]?.config?.corporateActions?.fractionalSharePolicy;
          report.smallReceipts=await auditThreeYearBatch({request,batchId:report.smallBatchId,expected:{...SMALL,fractionalSharePolicy:policy},
            rejectSynthetic:true,original16,lowMemory});
        }
        checkPair(verify?report.smallReceipts:plan.summary.smallReceipts,report.verified);
        report.pairVerified=true;
      }
    }
    if(page){
      await page.locator('#db-batch-status').filter({hasText:'全部完成并归档'}).waitFor();
      assert.equal(report.posts,1,'批次重复提交');assert.deepEqual(report.pageErrors,[]);
    }
    report.status='passed';
  }catch(error){
    report.status='failed';report.error=error.message;report.failures=error.errors;
    if(error.verified)report.verified=error.verified;
    throw error;
  }finally{
    if(page){
      report.pageStatus=await page.locator('#db-batch-status').textContent({timeout:2000}).catch(()=>null);
      await page.screenshot({path:file.replace(/\.json$/,'.png'),fullPage:true,animations:'disabled',timeout:30000}).catch(error=>{report.screenshotError=error.message;});
    }
    await browser?.close();
  }
}
main().catch(error=>{report.status='failed';report.error=error.message;console.error(error.message);process.exitCode=1;}).finally(()=>{
  report.finishedAt=new Date().toISOString();save();
  console.log(JSON.stringify({status:report.status,batchId:report.batchId,verified:report.verified?.length||0,file}));
});
