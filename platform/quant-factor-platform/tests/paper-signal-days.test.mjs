import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {recordPaperSignalDay,readPaperSignalDays} from '../paper-signal-days.mjs';
import {paperDeskRoot} from '../paper-desk.mjs';

const account='11111111-1111-4111-8111-111111111111';
const other='22222222-2222-4222-8222-222222222222';
function fixture(t){
  const projectRoot=mkdtempSync(join(tmpdir(),'mquant-signal-days-'));
  t.after(()=>rmSync(projectRoot,{recursive:true,force:true}));
  return projectRoot;
}

test('keeps distinct signals on one market day and merges repeated scans without changing first entry time',t=>{
  const root=fixture(t),mode='strategy',day='2026-12-02';
  const signal={day,at:'2026-12-02T01:31:00.000Z',signalId:'signal-a',sourceDay:'2026-12-01',signalDay:day,
    metadata:{selection_date:'2026-12-01'},pool:[{code:'000001',name:'平安银行',rank:1,score:.8,values:{weighted_kline_score:.8}}]};
  recordPaperSignalDay(root,mode,account,signal);
  recordPaperSignalDay(root,mode,account,{...signal,at:'2026-12-02T02:00:00.000Z',
    pool:[{code:'000001',name:'平安银行',rank:1,score:.7,values:{weighted_kline_score:.7}},
      {code:'600036',name:'招商银行',rank:2}],candidates:[{code:'000001',side:'buy',qty:100,sourceTime:'2026-12-02T02:00:00.000Z'}]});
  recordPaperSignalDay(root,mode,account,{...signal,signalId:'signal-b',at:'2026-12-02T02:05:00.000Z',pool:[{code:'000001',name:'平安银行',rank:1,score:.9}]});
  const rows=readPaperSignalDays(root,mode,account,{start:day,end:day});
  assert.equal(rows.length,1);
  assert.equal(rows[0].signals.length,2);
  const first=rows[0].signals.find(row=>row.signalId==='signal-a');
  assert.equal(first.at,signal.at);
  assert.equal(first.sourceDay,'2026-12-01');
  assert.equal(first.signalDay,day);
  assert.equal(first.metadata.selection_date,'2026-12-01');
  assert.equal(first.rows.find(row=>row.code==='000001').selection.score,.8);
  assert.equal(first.rows.find(row=>row.code==='000001').decision.qty,100);
  assert.ok(first.rows.some(row=>row.code==='600036'));
  assert.ok(rows[0].rows.some(row=>row.code==='000001'));
});

test('signal files remain isolated by mode and account',t=>{
  const root=fixture(t),input={day:'2026-12-02',at:'2026-12-02T01:31:00Z',signalId:'same',
    pool:[{code:'000001',rank:1}]};
  recordPaperSignalDay(root,'strategy',account,input);
  recordPaperSignalDay(root,'ai',account,{...input,pool:[{code:'600036',rank:1}]});
  recordPaperSignalDay(root,'strategy',other,{...input,pool:[{code:'000002',rank:1}]});
  assert.deepEqual(readPaperSignalDays(root,'strategy',account)[0].rows.map(row=>row.code),['000001']);
  assert.deepEqual(readPaperSignalDays(root,'ai',account)[0].rows.map(row=>row.code),['600036']);
  assert.deepEqual(readPaperSignalDays(root,'strategy',other)[0].rows.map(row=>row.code),['000002']);
});

test('invalid dates and codes are rejected and legacy row archives still read',t=>{
  const root=fixture(t),input={day:'2026-02-30',at:'not-a-time',signalId:'bad',pool:[{code:'000001'}]};
  recordPaperSignalDay(root,'strategy',account,input);
  const dir=join(paperDeskRoot(root,'strategy'),'signal-days',account);
  assert.equal(readPaperSignalDays(root,'strategy',account).length,0);
  const day='2026-12-01';mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,day+'.json'),JSON.stringify({schema:'paper.signal-day.v1',day,at:'2026-12-01T01:00:00Z',
    signalId:'legacy',rows:[{code:'000001',selection:{rank:1}},{code:'bad',selection:{rank:2}}]}));
  const [legacy]=readPaperSignalDays(root,'strategy',account);
  assert.equal(legacy.signals[0].sourceDay,null);
  assert.equal(legacy.signals[0].signalDay,day);
  assert.deepEqual(legacy.rows.map(row=>row.code),['000001']);
});
