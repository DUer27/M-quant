import test from 'node:test';
import assert from 'node:assert/strict';
import {averageRanks,computeKlineFromHistories,adjustKlineHistory} from '../backtest/kline-factors.mjs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {computeKlineFactors} from '../backtest/kline-factors.mjs';

test('K线沿用原Python rank01的NaN排名规则，有限值分母不含无定义样本',()=>{
  const ranks=averageRanks([{code:'a',v:NaN},{code:'b',v:10},{code:'c',v:20},{code:'d',v:Infinity}],'v');
  assert.deepEqual([...ranks].sort(),[['a',.5],['b',.5],['c',1],['d',.5]]);
});

test('零成交边界逐值对照原Python源码，不改变排名分母或原策略评分',()=>{
  const calendar=Array.from({length:250},(_,i)=>new Date(Date.UTC(2022,0,1+i)).toISOString().slice(0,10)),day=calendar.at(-1);
  const codes=Array.from({length:80},(_,i)=>'sz.'+String(i+1).padStart(6,'0'));
  const snapshot={calendar,stocks:Object.fromEntries(codes.map((code,i)=>[code,{security:code,ipoDate:calendar[0],adjustments:[],bars:calendar.map(date=>({date,code,open:10,high:10.2,low:9.8,close:10,volume:i?100+i:0,amount:i?1000+i:0,tradestatus:i?'1':'0',isST:'0',adjustflag:'3'}))}])),factors:{[day]:{codes}}};
  const root=fileURLToPath(new URL('../../../',import.meta.url));
  const script='import sys,json; from pathlib import Path; sys.path.insert(0,"tools"); from verify_kline_short_formula import reference; s=json.load(sys.stdin); print(json.dumps(reference(s,Path("outputs/sources/joinquant/scripts/m_quant_emotion_weighted_kline_strategy_backtest.py").read_text(encoding="utf-8-sig"),s["calendar"][-1])))';
  const result=spawnSync(process.env.PYTHON||'python',['-c',script],{cwd:root,input:JSON.stringify(snapshot),encoding:'utf8',maxBuffer:4*1024*1024,windowsHide:true});
  assert.equal(result.status,0,result.stderr);const expected=new Map(JSON.parse(result.stdout).map(row=>[row.code,row.values]));
  for(const row of computeKlineFactors(snapshot,day,codes).rows)for(const [key,value]of Object.entries(row.values))assert.ok(Math.abs(value-expected.get(row.code)[key])<1e-12,row.code+' '+key);
});

test('真实零成交停牌窗口保留样本并按原公式产生有限K线因子，缺少原始量额仍拒绝',()=>{
  const history=Array.from({length:250},(_,i)=>({date:new Date(Date.UTC(2022,0,1+i)).toISOString().slice(0,10),open:10,high:10,low:10,close:10,volume:0,amount:0}));
  const day=history.at(-1).date,active=history.map(row=>({...row,volume:100,amount:1000}));
  const result=computeKlineFromHistories({halt:history,active},day,['halt','active'],{minimumCrossSection:2});
  assert.equal(result.rows.length,2);assert.equal(result.rows[0].values.emotion_coefficient_240d,.5);
  assert.ok(result.rows.every(row=>Object.values(row.values).every(Number.isFinite)));
  const stock={security:'sz.000001',adjustments:[]},raw={...history[0],code:stock.security,adjustflag:'3',tradestatus:'0',isST:'0'};
  assert.throws(()=>adjustKlineHistory([{...raw,volume:undefined}],stock,day),/有效volume/);
  assert.throws(()=>adjustKlineHistory([{...raw,isST:null}],stock,day),/状态缺失/);
});
