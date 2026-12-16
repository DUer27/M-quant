import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {buildPaperReview} from '../paper-review.mjs';

function fixture(t){
  const projectRoot=mkdtempSync(join(tmpdir(),'mquant-paper-review-'));
  t.after(()=>rmSync(projectRoot,{recursive:true,force:true}));
  const account={available:true,id:randomUUID(),source:'virtual',day:'2026-12-16',
    integrity:{ok:true},orders:[],trades:[],quotes:[]};
  const query={mode:'strategy',account_id:account.id};
  return {projectRoot,account,query};
}

test('review reads the selected account identity and exposes a broker-disabled empty index',t=>{
  const f=fixture(t);
  const marketCalls=[];
  const result=buildPaperReview({...f,mode:'strategy',query:f.query,dailyProvider:code=>{marketCalls.push(code);}});
  assert.deepEqual(result,{accountId:f.account.id,securities:[],cases:[],brokerExecutionAllowed:false});
  assert.deepEqual(marketCalls,[]);
});

test('review rejects a stale account before reading any market data',t=>{
  const f=fixture(t),marketCalls=[];
  const account={...f.account,id:randomUUID()};
  assert.throws(()=>buildPaperReview({projectRoot:f.projectRoot,mode:'strategy',account,query:f.query,
    dailyProvider:code=>marketCalls.push(code)}),/当前账户已切换/);
  assert.deepEqual(marketCalls,[]);
});

test('review remains read-only and rejects unsupported modes, query keys, and broken ledgers',t=>{
  const f=fixture(t),before=structuredClone(f.account);
  assert.throws(()=>buildPaperReview({...f,mode:'other',query:{...f.query,mode:'other'}}),/请选择策略或 AI 模拟账户/);
  assert.throws(()=>buildPaperReview({...f,mode:'strategy',query:{...f.query,unexpected:'1'}}),/未知参数/);
  assert.throws(()=>buildPaperReview({...f,mode:'strategy',account:{...f.account,integrity:{ok:false}}}),/账本核对失败/);
  assert.deepEqual(f.account,before);
});
