// End-to-end paper acceptance: synthetic events only; never requests a market source.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,readdirSync,existsSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {join,relative} from 'node:path';
import {tmpdir} from 'node:os';
import {createPaperDesk} from '../platform/quant-factor-platform/paper-desk.mjs';
import {replayFee} from '../platform/quant-factor-platform/paper-replay.mjs';
import {deskUI} from '../platform/quant-factor-platform/tests/paper-desk-ui-harness.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)),base='http://127.0.0.1:5555',out=join(root,'outputs/live-market-data/paper-simulation');mkdirSync(out,{recursive:true});
function protect(){const files={};const walk=dir=>{if(!existsSync(dir))return;for(const entry of readdirSync(dir,{withFileTypes:true})){const path=join(dir,entry.name);if(entry.isDirectory())walk(path);else files[relative(root,path)]=createHash('sha256').update(readFileSync(path)).digest('hex');}};for(const dir of ['outputs/live-market-data/paper-replay','platform/quant-factor-platform/config','outputs/live-market-data/tdx-history/cache','outputs/live-market-data/tdx-local','outputs/live-market-data/intraday-trial/validation'])walk(join(root,dir));return files;}
async function http(path,body,expected=200){const response=await fetch(base+path,{signal:AbortSignal.timeout(10000),...(body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});assert.equal(response.status,expected,path);return response.json();}
if(process.argv.includes('--snapshot')){const snapshot={files:protect(),original:await http('/paper/api/replay/state'),automatic:(await http('/market-data-api/intraday/status?light=1')).automatic_enabled};writeFileSync(join(out,'before.json'),JSON.stringify(snapshot,null,2));console.log(JSON.stringify({protectedFiles:Object.keys(snapshot.files).length,automatic:snapshot.automatic,account:snapshot.original.id}));process.exit(0);}
const snapshot=JSON.parse(readFileSync(join(out,'before.json'),'utf8'));assert.deepEqual(protect(),snapshot.files);const results=[];let totalSteps=0,totalSyntheticTicks=0;
const temp=mkdtempSync(join(tmpdir(),'mquant-final-simulation-'));let desk;
try{
  desk=createPaperDesk({projectRoot:temp,timers:false});let serial=0;
  const act=body=>{const s=desk.status();return desk.action({...body,account_id:s.id,expected_revision:s.revision,request_id:'qa-'+(++serial)});};
  const advance=()=>{const start=performance.now();const v=act({action:'step'});totalSteps++;totalSyntheticTicks+=v.quotes.length;return {v,ms:performance.now()-start};};
  const px=(quote,side)=>side==='buy'?Math.min(quote.upperLimit,Math.round(quote.last*105)/100):quote.lowerLimit;
  for(const count of [3,10,50]){
    const a=desk.accounts();let v=desk.begin({source:'virtual',count,initialCash:count===50?10000000:1000000,request_id:'create-'+(++serial),expected_id:a.activeId,expected_revision:a.activeRevision});const samples=[];
    for(const q of v.quotes)act({action:'order',code:q.code,side:'buy',price:px(q,'buy'),qty:300});
    assert.equal(desk.status().trades.length,0);assert.ok(desk.status().reservedCash>0);
    samples.push(advance().ms);assert.equal(desk.status().orders.every(o=>o.status==='部分成交'),true);
    for(let i=0;i<3;i++)samples.push(advance().ms);
    v=desk.status();assert.equal(v.positions.every(p=>p.qty===300&&p.sellable===0),true);assert.equal(v.reservedCash,0);for(const o of v.orders)assert.equal(o.fees.commission,replayFee('buy',Math.round(o.notional*100)).commission/100);
    assert.throws(()=>act({action:'order',code:v.quotes[0].code,side:'sell',price:px(v.quotes[0],'sell'),qty:100}),/T\+1/);
    // Cancel/replace is atomic, and invalid amendments leave the persisted bytes identical.
    let o=act({action:'order',code:v.quotes[0].code,side:'buy',price:v.quotes[0].lowerLimit,qty:100}).orders[0];
    const file=join(temp,'outputs/live-market-data/paper-desk',v.id+'.json'),bytes=readFileSync(file,'utf8');assert.throws(()=>act({action:'amend',order_id:o.id,price:px(v.quotes[0],'buy'),qty:10000000}));assert.equal(readFileSync(file,'utf8'),bytes);
    v=act({action:'amend',order_id:o.id,price:px(v.quotes[0],'buy'),qty:200});assert.equal(v.orders.find(x=>x.id===o.id).status,'已撤单');for(let i=0;i<3;i++)samples.push(advance().ms);
    o=act({action:'order',code:v.quotes[1].code,side:'buy',price:v.quotes[1].lowerLimit,qty:100}).orders[0];act({action:'archive',order_id:o.id});v=act({action:'restore-order',order_id:o.id});assert.equal(v.orders[0].status,'已撤单');
    // Protected IOC must not invent a fill for an unconsumed remainder.
    const ioc=act({action:'order',code:v.quotes[1].code,side:'buy',type:'market',qty:500}).orders[0];samples.push(advance().ms);o=desk.status().orders.find(x=>x.id===ioc.id);assert.equal(o.status,'已失效');assert.ok(o.filled>0&&o.filled<500);assert.equal(o.reserve,0);
    // A stable request can be retried without an extra order; a strategy signal has a second dedupe key.
    act({action:'signals',enabled:true});v=desk.status();const signal={action:'signal',code:v.quotes[0].code,side:'buy',price:px(v.quotes[0],'buy'),qty:100,strategy_id:'synthetic-acceptance',signal_id:'pool-'+count,source_binding:v.sourceBinding,account_id:v.id,expected_revision:v.revision,request_id:'stable-'+count};v=desk.action(signal);assert.equal(desk.action(signal).duplicate,true);assert.equal(desk.receipt({account_id:v.id,request_id:signal.request_id}).processed,true);assert.throws(()=>act({...signal,request_id:undefined,account_id:undefined,expected_revision:undefined}),/信号已消费/);act({action:'signals',enabled:false});
    // Open DAY order expires on next virtual day; holdings become sellable under the model.
    v=desk.status();const pending=act({action:'order',code:v.quotes[2].code,side:'buy',price:v.quotes[2].lowerLimit,qty:100}).orders[0];v=act({action:'next-day'});assert.equal(v.orders.find(o=>o.id===pending.id).status,'已失效');assert.equal(v.positions.every(p=>p.qty===p.sellable),true);
    for(const p of v.positions){const q=v.quotes.find(q=>q.code===p.code);if(p.qty)act({action:'order',code:p.code,side:'sell',price:px(q,'sell'),qty:p.qty});}
    for(let i=0;i<6;i++)samples.push(advance().ms);v=desk.status();assert.equal(v.positions.every(p=>p.qty===0),true);assert.equal(v.orders.some(o=>['待成交','部分成交'].includes(o.status)),false);assert.equal(v.availableCash,v.total);assert.equal(v.integrity.ok,true);
    // Emergency stop, persistence, export and a finite-coordinate page draw.
    act({action:'kill'});assert.equal(desk.status().halted,true);act({action:'resume-trading'});act({action:'run'});desk.autoTick();totalSteps++;totalSyntheticTicks+=count;
    const resumed=createPaperDesk({projectRoot:temp,timers:false});v=resumed.status();assert.equal(v.running,false);assert.equal(v.tradingEnabled,false);assert.equal(v.integrity.ok,true);resumed.dispose();
    const report=desk.exportAccount();assert.ok(Math.abs(report.account.realized+report.account.unrealized-report.account.pnl)<1e-8);assert.equal(report.account.flows.length,report.account.trades.length);
    const t=await deskUI(desk);assert.equal(t.ui.getState().id,v.id);assert.match(t.get('health').textContent,/通过/);assert.ok(t.canvas.some(c=>c[0]==='lineTo'));assert.equal(t.stored.size,0);
    samples.sort((a,b)=>a-b);results.push({stocks:count,source:'synthetic-only',orders:v.orders.length,fills:v.trades.length,allPositionsClosed:true,availableCash:v.availableCash,realizedPnl:v.realized,fullBatchP50Ms:Math.round(samples[Math.floor(samples.length*.5)]*100)/100,fullBatchMaxMs:Math.round(samples.at(-1)*100)/100,integrity:true,partialFills:true,Tplus1:true,cumulativeFees:true,retryDedupe:true,atomicAmend:true,IOC:true,DAY:true,signals:true,restartPaused:true,exports:true,uiLogic:true});
  }
}finally{desk?.dispose();rmSync(temp,{recursive:true,force:true});}
// Deployed HTTP resources and method/origin guards. No acquisition endpoint is invoked.
for(const path of ['/paper/continuous/','/paper/assets/css/continuous.css','/paper/assets/js/continuous.js']){const r=await fetch(base+path);assert.equal(r.status,200,path);assert.ok((await r.text()).length>100);}
const contract=await http('/paper/api/desk/contract');assert.equal(contract.brokerExecutionAllowed,false);assert.equal(contract.priceUnit,'cent');await http('/paper/api/desk/action',undefined,405);
const cross=await fetch(base+'/paper/api/desk/action',{method:'POST',headers:{'Content-Type':'application/json',Origin:'http://example.invalid'},body:'{}'});assert.equal(cross.status,403);
let liveDemo=null;const current=await http('/paper/api/desk/state');
if(!current.available){
  let v=await http('/paper/api/desk/begin',{source:'virtual',count:3,initialCash:1000000,request_id:randomUUID(),expected_id:null,expected_revision:null});
  const action=async body=>v=await http('/paper/api/desk/action',{...body,account_id:v.id,expected_revision:v.revision,request_id:randomUUID()});
  for(const q of v.quotes)await action({action:'order',code:q.code,side:'buy',price:Math.round(q.last*105)/100,qty:300});
  for(let i=0;i<4;i++)await action({action:'step'});assert.ok(v.trades.length);assert.equal(v.positions.every(p=>p.qty===300),true);await action({action:'next-day'});
  for(const p of v.positions)await action({action:'order',code:p.code,side:'sell',price:v.quotes.find(q=>q.code===p.code).lowerLimit,qty:p.qty});
  for(let i=0;i<4;i++)await action({action:'step'});await action({action:'pause-trading'});assert.equal(v.integrity.ok,true);assert.equal(v.positions.every(p=>p.qty===0),true);assert.equal(v.reservedCash,0);assert.equal((await http('/paper/api/desk/export')).account.id,v.id);
  liveDemo={id:v.id,source:v.source,orders:v.orders.length,fills:v.trades.length,positionsClosed:true,running:v.running,tradingEnabled:v.tradingEnabled,integrity:v.integrity.ok};
}
assert.deepEqual(protect(),snapshot.files);assert.deepEqual(await http('/paper/api/replay/state'),snapshot.original);assert.equal((await http('/market-data-api/intraday/status?light=1')).automatic_enabled,snapshot.automatic);
const testLog=readFileSync(join(root,'outputs/live-market-data/paper-simulation-tests.log'),'utf8'),tests=Number(testLog.match(/tests (\d+)/)?.[1]);assert.ok(tests>=428);assert.match(testLog,/fail 0/);
const result={ok:true,checkedAt:new Date().toISOString(),summary:'3/10/50只纯虚拟样本闭环通过；'+tests+'项自动化测试通过',virtualOnly:true,results,totalSteps,totalSyntheticTicks,tests,liveDemo,protectedFiles:Object.keys(snapshot.files).length,originalAccountUnchanged:true,automaticEnabled:snapshot.automatic,newExternalCollectionRequests:0,brokerExecutionAllowed:false,actualDataAcceptance:false,visualAcceptance:false,visualNote:'页面逻辑和Canvas坐标已自动检查；未完成真实浏览器目视验收',reminder:'请接入实际数据实测；本结果不代表实际行情延迟、稳定性或真实交易所成交规则已验证。'};writeFileSync(join(out,'selfcheck.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
