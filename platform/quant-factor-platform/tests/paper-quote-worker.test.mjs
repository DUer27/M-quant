import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {getEventListeners} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {quoteWorker} from '../paper-live-feed.mjs';

// The temporary worker runs under Node. It implements both CLI forms without
// depending on Python, network availability, or a real provider session.
function fixture(t,source){
  const projectRoot=mkdtempSync(join(tmpdir(),'mquant quote bridge '));
  t.after(()=>rmSync(projectRoot,{force:true,recursive:true,maxRetries:10,retryDelay:60}));
  mkdirSync(join(projectRoot,'tools'));
  const log=join(projectRoot,'attempts');
  writeFileSync(join(projectRoot,'tools','paper_quote_fetch.py'),[
    "const fs=require('node:fs');",
    "const mode=process.argv[2];",
    "const codes=mode==='--stdin'?JSON.parse(fs.readFileSync(0,'utf8')):process.argv[3].split(',');",
    "fs.appendFileSync('attempts',String(process.pid)+'\\n');",
    source
  ].join('\n'));
  return {
    request:(codes,signal)=>quoteWorker({projectRoot,python:process.execPath,codes,signal}),
    attempts:()=>existsSync(log)?readFileSync(log,'utf8').trim().split(/\s+/).filter(Boolean):[]
  };
}
const pool=n=>Array.from({length:n},(_,i)=>String(i).padStart(6,'0'));

test('quote worker accepts a 200-code chunk on the legacy CLI and removes abort handlers',async t=>{
  const {request,attempts}=fixture(t,"process.stdout.write(JSON.stringify({mode,codes}));");
  const ctrl=new AbortController(), codes=[...pool(197),'688001','689009','920001'];
  assert.deepEqual(await request(codes,ctrl.signal),{mode:'--codes',codes});
  assert.equal(getEventListeners(ctrl.signal,'abort').length,0);
  assert.equal(attempts().length,1);
});

test('10,000 codes travel through stdin and a response over 2 MB arrives intact',async t=>{
  const {request,attempts}=fixture(t,"process.stdout.write(JSON.stringify({mode,codes,quotes:codes.map(code=>code+'量'.repeat(100))}));");
  const codes=pool(10000);
  const result=await request(codes);
  assert.equal(result.mode,'--stdin');
  assert.deepEqual(result.codes,codes);
  assert.equal(result.quotes.length,codes.length);
  assert.equal(result.quotes.at(-1),codes.at(-1)+'量'.repeat(100));
  assert.equal(attempts().length,1);
});

test('invalid requests and pre-cancelled operations never spawn a worker',async t=>{
  const {request,attempts}=fixture(t,"process.exit(1);");
  for(const codes of [null,[],pool(10001),['000001','000001'],['000001,000002'],[600000]]){
    await assert.rejects(request(codes),/报价请求/);
  }
  await assert.rejects(request(pool(400),AbortSignal.abort()),{name:'AbortError'});
  assert.equal(attempts().length,0);
});

test('a cancelled in-flight worker is stopped without relaunch or lingering handlers',async t=>{
  const {request,attempts}=fixture(t,"setInterval(()=>{},1000);");
  const ctrl=new AbortController();
  const pending=assert.rejects(request(pool(501),ctrl.signal),{name:'AbortError'});
  try{
    for(let i=0;!attempts().length&&i<200;i++)await delay(20);
    assert.equal(attempts().length,1);
  }finally{ctrl.abort();await pending;}
  assert.equal(getEventListeners(ctrl.signal,'abort').length,0);
  assert.equal(attempts().length,1);
});

test('corrupt JSON, excessive output and non-zero exits each fail once',async t=>{
  for(const [source,pattern] of [
    ["process.stdout.write('{');",SyntaxError],
    ["process.stdout.write('x'.repeat(3*1024*1024));",/安全容量/],
    ["process.stderr.write('provider offline');process.exitCode=1;",/provider offline/]
  ]){
    const {request,attempts}=fixture(t,source);
    await assert.rejects(request(['600036']),pattern);
    assert.equal(attempts().length,1);
  }
});

test('timeout stays at 8 s for small pools and scales by HTTP batch count',async t=>{
  const {request,attempts}=fixture(t,"setInterval(()=>{},1000);");
  t.mock.timers.enable({apis:['setTimeout']});
  for(const [n,ms] of [[50,8000],[200,16000],[501,48000]]) {
    const ctrl=new AbortController();
    const pending=assert.rejects(request(pool(n),ctrl.signal),new RegExp('超过'+ms/1000+'秒'));
    t.mock.timers.tick(ms-1);
    assert.equal(getEventListeners(ctrl.signal,'abort').length,1);
    t.mock.timers.tick(1);
    await pending;
    assert.equal(getEventListeners(ctrl.signal,'abort').length,0);
  }
  assert.ok(attempts().length<=3);
});
