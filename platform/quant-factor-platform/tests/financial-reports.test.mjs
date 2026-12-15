import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join,basename} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {createFinancialReports} from '../financial-reports.mjs';
import {warehousePath,warehouseReaders} from '../warehouse-paths.mjs';
import {auditView,mountFinancialReports} from '../assets/financial-reports.js';
import {parseCollectionRoute} from '../assets/view-route.js';

async function fixture(t){
  const projectRoot=await mkdtemp(join(tmpdir(),'financial-test-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  const receipts=[];
  let mode='ok';
  async function run(_,code,dir){
    await wait(20);
    if(mode==='failure')return {error:'原文为空'};
    const dates=mode==='short'?['2025-06-30']:['2025-06-30','2025-03-31'];
    const audits=dates.map((date,i)=>({date,ok:mode!=='held'||i!==0}));
    const records=audits.filter(a=>a.ok);
    const header={code,version:basename(dir),total:dates.length,latest:dates[0],dates:records.map(r=>r.date),passed:records.length};
    async function save(name,obj){
      const raw=JSON.stringify({...header,...obj});
      await writeFile(join(dir,name+'.json'),raw);
      return createHash('sha256').update(raw).digest('hex');
    }
    return {...header,auditHash:await save('audit',{audits}),dataHash:await save('verified',{records})};
  }
  const service=createFinancialReports({projectRoot,lookup:code=>code==='600000'?{name:'浦发银行'}:null,
    run,readJsonBody:req=>req.body,supplied:(...args)=>receipts.push(args),sendJson:(res,data,status)=>Object.assign(res,{status,data})});
  async function call(action,code='600000',extra='',origin='http://localhost'){
    const res={},path='/financial-api/'+action;
    await service.handle({method:action==='refresh'?'POST':'GET',headers:{host:'localhost',origin},body:{code},url:path+'?code='+code+extra},res,path);
    return res;
  }
  async function finish(){
    for(let i=0;i<200;i++){
      const {data}=await call('status');
      if(!data.running)return data;
      await wait(10);
    }
    throw Error('job did not complete');
  }
  return {call,finish,receipts,projectRoot,change:value=>{mode=value;}};
}

test('only registered Shanghai/Shenzhen stocks can refresh from this origin',async t=>{
  const {call,receipts}=await fixture(t);
  assert.equal((await call('refresh','600000','','http://outside')).status,403);
  assert.equal((await call('refresh','600001')).status,404);
  assert.equal((await call('refresh','920001')).status,400);
  assert.equal((await call('published')).status,404);
  assert.equal(receipts.length,0);
  assert.equal(warehouseReaders.finance,'/financial-api/published');
});

test('concurrent refresh, rejected latest, historical loss and network failure preserve publication',async t=>{
  const {call,finish,change,receipts}=await fixture(t);
  assert.equal((await call('refresh')).status,202);
  assert.equal((await call('refresh')).status,409);
  const first=await finish();
  assert.equal(first.attempt.state,'published');
  assert.equal((await call('published','600000','&date=2025-06-30')).data.records.length,1);
  assert.equal((await call('published','600000','&version=stale')).status,409);
  assert.equal((await call('published','600000','&date=2024-06-30')).status,404);
  assert.equal(receipts.length,1);
  for(const mode of ['held','short','failure']){
    change(mode);
    await call('refresh');
    assert.equal((await call('published')).data.version,first.published.version);
    const next=await finish();
    assert.equal(next.attempt.state,mode==='failure'?'failed':'held');
    assert.notEqual((await call('audit')).data.version,first.published.version);
    assert.deepEqual(next.published,first.published);
  }
});

test('damaged snapshot is blocked and produces no supply receipt',async t=>{
  const {call,finish,receipts,projectRoot}=await fixture(t);
  await call('refresh');
  const {published}=await finish();
  await writeFile(warehousePath(projectRoot,'financial','600000',published.version,'verified.json'),'{}');
  assert.equal((await call('published')).status,500);
  assert.equal(receipts.length,0);
});

test('finance route renders escaped audit details and never collects on entry',async()=>{
  assert.deepEqual(parseCollectionRoute('#data-collection/tasks/finance'),{view:'tasks',section:'finance'});
  const html=auditView({errors:['<img>'],warnings:[],duplicates:[],missing:{},notices:{},checks:[
    {field:'归母净利润',left:'76795900.0000',right:'76332100',delta:'463800.00',reason:'差异'}]});
  assert.match(html,/463,800/);
  assert.match(html,/&lt;img&gt;/);
  const nodes={input:{value:'600000'}},calls=[];
  const root={classList:{add(){}},querySelector:s=>nodes[s]??={}};
  let visible=false;
  const ui=mountFinancialReports(root,()=>visible,async(url,opts)=>{
    calls.push([url,opts]);
    return {ok:true,json:async()=>({name:'浦发银行'})};
  });
  ui.sync();assert.equal(calls.length,0);
  visible=true;ui.sync();await wait(5);
  assert.deepEqual(calls,[['/financial-api/status?code=600000',undefined]]);
  await nodes['[data-collect]'].onclick();
  assert.equal(calls[1][1].method,'POST');
});
