import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {warehousePath} from '../warehouse-paths.mjs';
import {digest} from '../daily-warehouse.mjs';
import {buildDailyWarehouse} from '../daily-warehouse-builder.mjs';
import {calculateLcr,createLcr,lcrInputs} from '../paper-lcr.mjs';

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'mquant-lcr-'));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const path=(...args)=>warehousePath(root,...args);
  function write(file,data){
    mkdirSync(dirname(file),{recursive:true});
    const bytes=typeof data==='string'?data:JSON.stringify(data);
    writeFileSync(file,bytes);
    return digest(bytes);
  }
  const dates=[];
  for(let ms=Date.parse('2026-07-01');dates.length<22;ms+=86400000){
    const d=new Date(ms);
    if(![0,6].includes(d.getUTCDay()))dates.push(d.toISOString().slice(0,10));
  }
  const sessions=dates.slice(0,21),day=sessions.at(-1),next=dates.at(-1);
  const now=new Date(day+'T20:00:00+08:00');
  const codes=Array.from({length:501},(_,i)=>String(600000+i));
  const local=codes.slice(0,500),members=codes.slice(1).map(code=>({code:'sh.'+code,updateDate:day}));
  write(path('calendar'),{dates});
  write(path('library'),{stocks:codes.map(code=>({code,name:'股票'+code}))});
  write(path('csi500'),'code\n'+local.join('\n'));
  write(path('outputs','sources/joinquant/results/csi500_low_crowding_reversal_index_enhancement_v1_candidate_20260723-001813.json'),
    {latest_selection:{date:'2026-06-16',codes:local.slice(0,15)}});
  const pub={schema:'mquant.paper-daily-records.v1',last_run:'batch',target:day,codes:{}};
  for(const code of [...local.slice(0,252),'600500']){
    const rows=sessions.map(d=>({d,o:10,h:11,l:9,c:10,volume_shares:1000,amount:code==='600500'?20000:10000}));
    const base=write(path('market','unified-history',code+'.json'),{
      schema:'mquant.unified-history.v1',provider:'mquant.unified.daily.raw',code,adjust:'none',
      volume_unit:'shares',amount_unit:'yuan',target_start:dates[0],as_of:day,count:21,rows});
    pub.codes[code]={code,run_id:'batch',rows:21,data_date:day,checked_through:day,fingerprint:{base,overlay:null}};
  }
  write(path('daily'),pub);
  const dir=path('screenSync','csi500'),manifest=join(dir,'manifest.json');
  const stocks=Object.fromEntries(members.map(({code})=>[code.slice(3),{
    security:code,adjustments:[],evidence:{adjustments:{parameters:{end_date:day}}},
    bars:sessions.map(date=>({date,code,close:'10',adjustflag:'3',
      tradestatus:code==='sh.600002'&&date===day?'0':'1',isST:code==='sh.600001'?'1':'0'}))
  }]));
  function publish(){
    const schema='paper.screen-reference.v1',period={start:day,end:day};
    const bytes=JSON.stringify({schema,source:'baostock',period,universe:{id:'csi500',expectedMemberCount:500},
      memberships:{[day]:{members,versionDates:[day]}},stocks,
      benchmark:{parameters:{code:'sh.000905'},errorCode:'0',rows:[{date:day,code:'sh.000905',close:'5500'}]}});
    const snapshotId=digest(bytes);
    write(join(dir,'snapshots',snapshotId+'.json'),bytes);
    write(manifest,{schema,snapshotId,period});
    return snapshotId;
  }
  return {root,now,day,next,stocks,publish,manifest,csv:path('csi500')};
}

test('动态池按当日成分过滤 ST 和停牌，保留 250 只门槛，原始数据与索引排名一致',t=>{
  const {root,now,publish,stocks,manifest}=fixture(t);
  const run=()=>calculateLcr(root,lcrInputs(root,now));
  const snapshotId=publish(),original=run(),v=original.paper_lcr_v2_1;
  assert.equal(v.referenceId,snapshotId);
  assert.equal(v.eligible,250);
  assert.equal(v.selected.length,10);
  assert.equal(v.selected[0].code,'600500');
  assert.ok(v.selected.every(x=>!['600000','600001','600002'].includes(x.code)));
  assert.equal(original.paper_lcr_v0.eligible,250);
  assert.equal(original.paper_lcr_v1.eligible,250);
  assert.equal(original.paper_lcr_v2.eligible,15);
  buildDailyWarehouse({projectRoot:root,now});
  assert.deepEqual(run(),original);
  stocks['600003'].bars.at(-1).close='12';
  publish();
  const below=run().paper_lcr_v2_1;
  assert.equal(below.eligible,249);
  assert.deepEqual(below.selected,[]);
  rmSync(manifest);
  const missing=run();
  assert.match(missing.paper_lcr_v2_1.reason,/成分/);
  // A published CSI500 snapshot supersedes the static sample. A lost manifest blocks reuse.
  for(const id of ['paper_lcr_v0','paper_lcr_v1']){
    assert.equal(missing[id].eligible,0);
    assert.deepEqual(missing[id].selected,[]);
  }
  assert.deepEqual(missing.paper_lcr_v2,original.paper_lcr_v2);
});

test('动态池只在次日有效，静态名单缺失不阻断，成分变化或失效时禁止沿用旧信号',async t=>{
  const {root,now,next,publish,stocks,manifest,csv}=fixture(t);
  let at=now;
  const id='paper_lcr_v2_1',profile={strategyId:id,strategyVersion:'lcr-ohlcv.v2_1.2',sourceKind:'market-screen'};
  const lcr=createLcr({projectRoot:root,now:()=>at});
  const original=publish();
  await lcr.refresh();
  const catalog=[];
  lcr.decorate(catalog);
  assert.equal(catalog.find(x=>x.id===id).status,'ready');
  assert.equal(lcr.resolve(profile).signal,undefined);
  at=new Date(next+'T10:00:00+08:00');
  const {signal}=lcr.resolve(profile);
  assert.equal(signal.provenance.referenceId,original);
  assert.equal(signal.provenance.basketHash,undefined);
  assert.equal(signal.portfolio[0].symbol,'600500');
  assert.equal(lcr.resolve({...profile,strategyVersion:'lcr-ohlcv.v2_1.1'}).signal,undefined);
  rmSync(csv);
  assert.equal(lcr.resolve(profile).signal.signal_id,signal.signal_id);
  await lcr.refresh();
  assert.equal(lcr.resolve(profile).signal.signal_id,signal.signal_id);
  stocks['600001'].bars.at(-1).isST='0';
  const revised=publish();
  assert.equal(lcr.resolve(profile).signal,undefined);
  await lcr.refresh();
  assert.equal(lcr.resolve(profile).signal.provenance.referenceId,revised);
  assert.notEqual(lcr.resolve(profile).signal.signal_id,signal.signal_id);
  at=new Date(next+'T15:00:00+08:00');
  assert.equal(lcr.resolve(profile).signal,undefined);
  at=new Date(next+'T10:01:00+08:00');
  writeFileSync(manifest,'{}');
  assert.equal(lcr.resolve(profile).signal,undefined);
  await lcr.refresh();
  assert.match(lcr.resolve(profile).reason,/成分/);
  assert.ok(lcr.resolve({...profile,strategyId:'paper_lcr_v2',strategyVersion:'lcr-ohlcv.v2.1'}).signal);
});
