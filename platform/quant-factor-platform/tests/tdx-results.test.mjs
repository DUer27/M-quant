import test from 'node:test';
import assert from 'node:assert/strict';
import {renderTdxResults} from '../assets/tdx-results.js';

function fixture(run){
  const old=globalThis.document,fields=new Map();
  const element=()=>({textContent:'',children:[],append(...nodes){this.children.push(...nodes);},replaceChildren(){this.children=[];}});
  const root={querySelector(selector){const key=selector.match(/"([^"]+)"/)[1];if(!fields.has(key))fields.set(key,element());return fields.get(key);}};
  globalThis.document={createElement:element};
  const text=node=>[node.textContent,...node.children.map(text)].join(' ');
  try{return run({root,fields,text});}finally{globalThis.document=old;}
}

test('handshake with empty quotes and a two-byte minute response is displayed as failed with no invented data',()=>fixture(({root,fields,text})=>{
  renderTdxResults(root,{state:'failed',current_config:true,report:{coverage:{quotes:0,minutes:0,total:3},quotes:[],minutes:[],elapsed_seconds:1,
    attempts:[{host:'127.0.0.1',port:7709,handshake:true,payloads:[{kind:'minute',body_length:2,body_prefix_hex:'2003'}],checks:[{kind:'minute',code:'000001',ok:false,elapsed_seconds:.1,reason:'unpack requires a buffer of 4 bytes'}]}]}});
  assert.match(fields.get('tdx-state').textContent,/失败/);assert.match(fields.get('tdx-summary').textContent,/报价0\/3只/);
  assert.match(text(fields.get('tdx-results')),/尚无有效报价/);assert.doesNotMatch(text(fields.get('tdx-results')),/最新价/);
  assert.match(text(fields.get('tdx-attempts')),/握手完成/);assert.match(text(fields.get('tdx-attempts')),/2字节/);
  assert.match(text(fields.get('tdx-attempts')),/unpack requires/);
}));

test('historical samples expose raw clock and native units without promising current live or closed minutes',()=>fixture(({root,fields,text})=>{
  renderTdxResults(root,{state:'configuration_changed',current_config:false,report:{coverage:{quotes:1,minutes:1,total:1},elapsed_seconds:2,
    quotes:[{code:'000001',name:'fixture',last:10,previous_close:9.8,volume_raw:100,amount_raw:1000,source_clock_raw:'15:00:00',received_at:'2026-11-30T07:01:00Z',bids:[],asks:[]}],
    minutes:[{code:'000001',name:'fixture',as_of:'2026-11-30',count:1,rows:[{time:'2026-11-30T15:00:00+08:00',open:10,high:11,low:9,close:10,volume_raw:100,amount_raw:1000}]}],attempts:[]}});
  assert.match(fields.get('tdx-state').textContent,/旧结果/);assert.match(fields.get('tdx-summary').textContent,/不视为新名单结果/);
  const value=text(fields.get('tdx-results'));assert.match(value,/源日期和延迟尚未确认/);assert.match(value,/2026-11-30/);assert.match(value,/策略准入关闭/);
}));

test('official client permission denial preserves available quotes and actual daily history counts',()=>fixture(({root,fields,text})=>{
  renderTdxResults(root,{state:'partial',current_config:true,report:{transport:'tq_local_http',capabilities:{minute:'permission_denied'},
    coverage:{quotes:1,daily:1,minutes:0,total:1},elapsed_seconds:.2,quotes:[{code:'000001',name:'fixture',last:10,previous_close:9.9,
      volume_raw:100,amount_raw:10,source_date:'2026-12-01',source_time:null,source_clock_raw:null,book_depth:1,
      received_at:'2026-12-01T18:00:00+08:00',bids:[{price:9.99,volume_raw:1}],asks:[{price:10.01,volume_raw:1}]}],minutes:[],
    daily:[{code:'000001',name:'fixture',as_of:'2026-12-01',count:1,note:'请求5条，实际返回1条',rows:[{date:'2026-12-01',open:10,high:11,low:9,close:10,volume_shares:10000,amount_yuan:100000}]}],attempts:[]}});
  assert.match(fields.get('tdx-state').textContent,/分钟需要L2权限/);assert.match(fields.get('tdx-summary').textContent,/日线1\/1只/);
  const value=text(fields.get('tdx-results'));assert.match(value,/实际返回1条/);assert.match(value,/有效1\/5档/);assert.match(value,/缺少刷新时刻/);
  assert.match(value,/未开通收费服务/);assert.doesNotMatch(value,/源时钟（未核实日期）/);
}));

test('TQ failures retain this run’s coverage and identify older samples as historical',()=>fixture(({root,fields,text})=>{
  renderTdxResults(root,{state:'failed',current_config:true,error:'无法连接通达信 TQ 接口 127.0.0.1:17709。',
    cached_sample:{finished_at:'2026-12-01T15:30:00+08:00'},
    report:{transport:'tq_local_http',coverage:{quotes:0,daily:0,minutes:0,total:3},elapsed_seconds:.1,attempts:[]}});
  assert.match(fields.get('tdx-summary').textContent,/无法连接.*127\.0\.0\.1:17709.*报价0\/3只.*日线0\/3只.*分钟0\/3只/);
  assert.match(text(fields.get('tdx-results')),/上次留存样本.*不计入本轮/);
  assert.doesNotMatch(text(fields.get('tdx-results')),/最新价/);
}));
