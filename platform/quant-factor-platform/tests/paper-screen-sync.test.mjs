import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {createScreenSync} from '../paper-screen-sync.mjs';
import {paperWindow,joinPaperRows} from '../paper-screen-reference.mjs';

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

test('sync runs once after publication and 18:30, skips already supplied days and coalesces requests',async t=>{
  const projectRoot=mkdtempSync(join(tmpdir(),'mquant-sync-'));
  t.after(()=>rmSync(projectRoot,{recursive:true,force:true}));
  const runtime=join(projectRoot,'outputs/live-market-data'),dir=join(runtime,'paper-screen-sync');
  mkdirSync(join(runtime,'paper-market'),{recursive:true});mkdirSync(join(dir,'snapshots'),{recursive:true});
  const target='2026-12-14';
  writeFileSync(join(runtime,'paper-market/daily-records.json'),JSON.stringify({schema:'mquant.paper-daily-records.v1',target,codes:{'000001':{}}}));
  let ms=Date.parse(target+'T10:29:59Z'),runs=0;
  const sync=createScreenSync({projectRoot,now:()=>new Date(ms),python:'python',launch:(python,args)=>{
    assert.match(args[1],/sync_paper_screen.py$/);runs++;
    const worker=new EventEmitter();setImmediate(()=>worker.emit('close',0));return worker;
  }});
  await sync.check();assert.equal(runs,0);
  ms+=1000;await Promise.all([sync.check(),sync.check()]);assert.equal(runs,1);
  await sync.check();assert.equal(runs,1);
  const snapshotId='e'.repeat(64);
  writeFileSync(join(dir,'manifest.json'),JSON.stringify({period:{end:target},snapshotId}));
  writeFileSync(join(dir,'snapshots',snapshotId+'.json'),'{}');
  ms+=31*60_000;await sync.check();assert.equal(runs,1);
});
