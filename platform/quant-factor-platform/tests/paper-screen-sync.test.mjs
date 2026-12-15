import {lcrInputs,createLcr,rankLcr} from '../paper-lcr.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {createHash} from 'node:crypto';
import {createScreenSync} from '../paper-screen-sync.mjs';
import {paperWindow,joinPaperRows,referenceForDay,readSupplement,screenDirectory} from '../paper-screen-reference.mjs';

test('only explicit suspended sessions may supplement a gap, only paper data supplies active sessions',()=>{
  const security='sh.600000',code='600000',days=['2026-12-10','2026-12-11','2026-12-14'];
  const states=days.map(date=>({date,code:security,close:'21',open:'20',high:'21',low:'20',adjustflag:'3',isST:'0',tradestatus:'1'}));
  const meta={security,bars:states,adjustments:[]};
  const bars=[days[0],days[2]].map(d=>({d,o:19,c:21,h:23,l:17,amount:80000,volume_shares:4000}));
  assert.throws(()=>paperWindow(meta,bars,days,code),/停牌/);
  Object.assign(states[1],{tradestatus:'0',volume:'',amount:''});
  const window=paperWindow(meta,bars,days,code);
  assert.deepEqual(window.suspensions,[days[1]]);
  const result=joinPaperRows(meta,window.rows,code);
  assert.equal(result[1].volume,0);
  assert.equal(result[2].open,19);
  states[2].close=50;
  assert.throws(()=>joinPaperRows(meta,window.rows,code),/收盘价/);
  states[2].close=21;states[2].isST=null;
  assert.throws(()=>joinPaperRows(meta,window.rows,code),/交易状态/);
});

function fixture(t){
  const projectRoot=mkdtempSync(join(tmpdir(),'mquant-sync-'));
  t.after(()=>rmSync(projectRoot,{recursive:true,force:true}));
  const runtime=join(projectRoot,'outputs/live-market-data'),dir=join(runtime,'paper-screen-sync');
  mkdirSync(join(runtime,'paper-market'),{recursive:true});mkdirSync(join(dir,'snapshots'),{recursive:true});
  const target='2026-12-14';
  writeFileSync(join(runtime,'paper-market/daily-records.json'),JSON.stringify({schema:'mquant.paper-daily-records.v1',target,codes:{'000001':{}}}));
  let ms=Date.parse(target+'T10:29:59Z');
  const runs=[];
  const sync=createScreenSync({projectRoot,now:()=>new Date(ms),python:'python',launch:(python,args)=>{
    assert.match(args[1],/sync_paper_screen.py$/);assert.equal(args[2],'--universe');runs.push(args[3]);
    const worker=new EventEmitter();setImmediate(()=>worker.emit('close',0));return worker;
  }});
  return {projectRoot,dir,target,runs,sync,advance:delta=>{ms+=delta;}};
}

function publish500(root,day,change=()=>{}){
  const dir=screenDirectory(root,'csi500');
  mkdirSync(join(dir,'snapshots'),{recursive:true});
  const members=Array.from({length:500},(_,i)=>({code:'sh.'+(600000+i),updateDate:day}));
  const stocks=Object.fromEntries(members.map(({code},i)=>[code.slice(3),{security:code,adjustments:[],
    evidence:{adjustments:{parameters:{end_date:day}}},bars:[{date:day,code,adjustflag:'3',tradestatus:i?'1':'0',isST:'0'}]}]));
  const schema='paper.screen-reference.v1',period={start:day,end:day};
  const snapshot={schema,period,source:'baostock',universe:{id:'csi500',expectedMemberCount:500},stocks,
    memberships:{[day]:{members,versionDates:[day]}},benchmark:{parameters:{code:'sh.000905'},errorCode:'0',rows:[{date:day,code:'sh.000905',close:'5500'}]}};
  change(snapshot);
  const bytes=JSON.stringify(snapshot),snapshotId=createHash('sha256').update(bytes).digest('hex');
  const path=join(dir,'snapshots',snapshotId+'.json');
  writeFileSync(path,bytes);writeFileSync(join(dir,'manifest.json'),JSON.stringify({schema,period,snapshotId}));
  return path;
}

test('one job per index after 18:30, coalescing checks and retrying only missing publications',async t=>{
  const {projectRoot,dir,target,runs,sync,advance}=fixture(t);
  await sync.check();assert.deepEqual(runs,[]);
  advance(1000);await Promise.all([sync.check(),sync.check()]);assert.deepEqual(runs,['csi300','csi500']);
  await sync.check();assert.equal(runs.length,2);
  const snapshotId='e'.repeat(64);
  writeFileSync(join(dir,'manifest.json'),JSON.stringify({period:{end:target},snapshotId}));
  writeFileSync(join(dir,'snapshots',snapshotId+'.json'),'{}');
  advance(31*60_000);await sync.check();assert.deepEqual(runs,['csi300','csi500','csi500']);
  const path=publish500(projectRoot,target);
  advance(31*60_000);await sync.check();assert.equal(runs.length,3);
  assert.equal(sync.status(target).state,'ready');assert.equal(sync.status(target).suspended,1);
  writeFileSync(path,'{}');assert.equal(sync.status(target).state,'invalid');
  await sync.check();assert.deepEqual(runs,['csi300','csi500','csi500','csi500']);
});

test('a current CSI 300 archive cannot suppress CSI 500 or fill its missing dates',async t=>{
  const {projectRoot,target,sync,runs,advance}=fixture(t);
  const core=join(projectRoot,'outputs/core-backtest');mkdirSync(core,{recursive:true});
  writeFileSync(join(core,'latest-snapshot.json'),JSON.stringify({period:{end:target}}));
  advance(1000);await sync.check();assert.deepEqual(runs,['csi500']);
  publish500(projectRoot,target);
  assert.equal(readSupplement(projectRoot),null);
  assert.equal(referenceForDay(projectRoot,target,'csi500').snapshot.memberships[target].members.length,500);
  assert.throws(()=>referenceForDay(projectRoot,'2026-12-11','csi500'),/缺少已核验中证500/);
  assert.throws(()=>readSupplement(projectRoot,'../other'),/未支持/);
});

test('CSI 500 rejects wrong identity, missing states and forward-dated constituents',t=>{
  const {projectRoot,target}=fixture(t);
  for(const change of [s=>s.universe.id='csi300',s=>s.memberships[target].members.pop(),
    s=>s.memberships[target].members[0].updateDate='2026-12-15',s=>s.stocks['600000'].bars=[],
    s=>s.benchmark.parameters.code='sz.000905',s=>s.stocks['600000'].adjustments=null]){
    publish500(projectRoot,target,change);
    assert.throws(()=>readSupplement(projectRoot,'csi500'));
  }
});

test('LCR follows the verified CSI500 day, invalidates its cache and keeps the fixed basket independent',async t=>{
  const {projectRoot,target}=fixture(t);
  const runtime=join(projectRoot,'outputs/live-market-data'),now=()=>new Date('2026-12-15T09:35:00+08:00');
  writeFileSync(join(runtime,'paper-market/daily-records.json'),JSON.stringify({schema:'mquant.paper-daily-records.v1',target,last_run:'demo'}));
  writeFileSync(join(runtime,'calendar.json'),JSON.stringify({dates:[target,'2026-12-15']}));
  const local=join(projectRoot,'outputs/sources/akshare/index_enhancement/processed');
  mkdirSync(local,{recursive:true});
  writeFileSync(join(local,'csi500_pool.csv'),'code,name\n'+Array.from({length:500},(_,i)=>String(i+1).padStart(6,'0')+',demo').join('\n'));
  const calls=[];
  const lcr=createLcr({projectRoot,now,calculate:async(_,i)=>{calls.push(i);return rankLcr(i,[]);}});
  await lcr.refresh();assert.equal(calls[0].provenance.poolSource,'csi500-static');
  const path=publish500(projectRoot,target,s=>s.stocks['600001'].bars[0].isST='1');
  await lcr.refresh();const input=calls[1];
  assert.equal(input.pool[0],'600000');
  assert.equal(input.provenance.poolSource,'csi500-sync');
  assert.ok(path.endsWith(input.provenance.poolSnapshotId+'.json'));
  assert.deepEqual(input.excluded,['600000','600001']);
  const sessions=Array.from({length:21},(_,i)=>new Date(Date.parse(target)-(20-i)*86400000).toISOString().slice(0,10));
  const result=rankLcr({...input,sessions,basket:['600000']},input.pool.slice(0,3).map(code=>({
    code,name:'测试',day:sessions.map(d=>({d,c:10,h:11,l:9,v:100,amount:100000})),
    provenance:{adjust:'none',dailyCollection:{runId:'demo',checkedThrough:target}}
  })));
  assert.equal(result.paper_lcr_v1.eligible,1);assert.equal(result.paper_lcr_v2.eligible,1);
  writeFileSync(path,'{}');await lcr.refresh();
  assert.match(calls[2].poolIssue,/SHA/);assert.equal(calls[2].pool.length,0);
  publish500(projectRoot,'2026-12-11');
  assert.match(lcrInputs(projectRoot,now()).poolIssue,/缺少已同步/);
  unlinkSync(join(screenDirectory(projectRoot,'csi500'),'manifest.json'));
  assert.match(lcrInputs(projectRoot,now()).poolIssue,/清单缺失/);
});

test('中证500窗口按当日成分读取，只有连续核验停牌允许价格回执早于查询日',async t=>{
  const {projectRoot,target}=fixture(t),runtime=join(projectRoot,'outputs/live-market-data');
  const {withIndexWindow}=await import('../index-daily-window.mjs');
  const {buildDailyWarehouse}=await import('../daily-warehouse-builder.mjs');
  const code='600000',security='sh.'+code,days=['2026-12-10','2026-12-11',target];
  const saved={schema:'mquant.unified-history.v1',provider:'mquant.unified.daily.raw',code,adjust:'none',volume_unit:'shares',amount_unit:'yuan',
    target_start:days[0],as_of:days[0],count:1,rows:[{d:days[0],o:10,h:10,l:10,c:10,volume_shares:100,amount:1000}]};
  mkdirSync(join(runtime,'unified-history'));
  const bytes=JSON.stringify(saved),base=createHash('sha256').update(bytes).digest('hex');
  writeFileSync(join(runtime,'unified-history',code+'.json'),bytes);
  writeFileSync(join(runtime,'calendar.json'),JSON.stringify({dates:days}));
  writeFileSync(join(runtime,'paper-market/daily-records.json'),JSON.stringify({schema:'mquant.paper-daily-records.v1',target,
    codes:{[code]:{code,rows:1,checked_through:days[0],data_date:days[0],fingerprint:{base,overlay:null}}}}));
  const options={projectRoot,universe:'csi500',asOf:target,sessions:3,now:new Date(target+'T20:00:00+08:00')};
  buildDailyWarehouse(options);
  const publish=(active=false)=>publish500(projectRoot,target,s=>{
    s.stocks[code].bars=days.map((date,i)=>({date,code:security,open:'10',high:'10',low:'10',close:'10',adjustflag:'3',
      isST:'0',volume:'',amount:'',tradestatus:i===0||active&&i===1?'1':'0'}));
    s.stocks[code].adjustments=[{code:security,dividOperateDate:'2026-12-15',backAdjustFactor:2}];
  });
  publish();
  withIndexWindow(options,({get,members,stats})=>{
    assert.equal(members.size,500);
    assert.throws(()=>get('000001'),/成分/);
    const data=get(code);
    assert.deepEqual(data.suspensions,days.slice(1));
    assert.deepEqual(data.raw.map(row=>row.volume),[100,0,0]);
    assert.deepEqual(data.adjustments,[]);
    assert.equal(stats.indexed,1);
  });
  assert.throws(()=>withIndexWindow({...options,now:target+'T17:00:00+08:00'},()=>{}),/可见/);
  assert.throws(()=>withIndexWindow({...options,asOf:days[0]},()=>{}),/成分/);
  publish(true);
  assert.throws(()=>withIndexWindow(options,({get})=>get(code)),/停牌/);
});
