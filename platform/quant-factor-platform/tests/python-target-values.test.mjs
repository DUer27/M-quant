import test from 'node:test';
import assert from 'node:assert/strict';
import {runPythonBacktest} from '../backtest/python-engine.mjs';
import {createPythonSession} from '../backtest/python-runtime/session.mjs';
import {validatePythonSnapshot} from '../backtest/python-data.mjs';
import {pythonSnapshot,pythonInput,pythonProduct} from './fixtures/python-strategy-fixture.mjs';

function simulate(code,snapshot=pythonSnapshot()){
  return runPythonBacktest({
    definition:pythonProduct('from mquant_api import order_target_value, StrategyAPIError\n'+code),
    input:pythonInput,identity:{runId:'synthetic-target-values'},
    openDataset:async(_,config)=>({...await validatePythonSnapshot(snapshot,config),snapshotId:'synthetic',close(){}}),
    runtimeFactory:opts=>createPythonSession({...opts,mode:'trusted-process',allowTrustedProcess:true}),
  });
}
test('分组目标金额与相同顺序逐只委托的信号、费用和成交一致',async()=>{
  const code='def handle_data(c,d):\n    if c.session_date not in ("2026-11-02","2026-11-04"): return\n    names=sorted(d)\n    value=25000 if c.session_date=="2026-11-02" else 0\n    ';
  const batch=await simulate(code+'result=order_target_value(names,value)\n    assert [r["status"] for r in result]==["submitted"]*2');
  const single=await simulate(code+'for name in names: order_target_value(name,value)');
  assert.equal(batch.fills.length,4);
  for(const key of ['signals','orders','fills','daily','fees','finalAccount'])assert.deepEqual(batch[key],single[key]);
});
test('分组拒绝空名单、重复标的、超额和未知代码且无部分提交',async()=>{
  const out=await simulate([
    'def handle_data(c,d):',
    '    if c.session_date!="2026-11-02": return',
    '    for names in ([], ["sh.600000"]*2, ["sh."+str(600000+i) for i in range(101)], ["sh.600000","sh.666666"]):',
    '        try: order_target_value(names,25000)',
    '        except StrategyAPIError as err: assert err.code in ("ORDER_BATCH_INVALID","SECURITY_UNAVAILABLE")',
    '        else: raise AssertionError("不合法的批次必须拒绝")',
  ].join('\n'));
  assert.equal(out.orders.length,0);
});
test('分组维持逐只股票池检查，单只拒单不影响其他合法标的',async()=>{
  const s=pythonSnapshot();
  s.stocks['600000'].bars[2].isST='1';
  const out=await simulate([
    'def handle_data(c,d):',
    '    if c.session_date!="2026-11-02": return',
    '    a,b=order_target_value(["sh.600000","sz.000001"],25000)',
    '    assert a["code"]=="SECURITY_NOT_IN_UNIVERSE" and b["status"]=="submitted"',
  ].join('\n'),s);
  assert.deepEqual(out.fills.map(f=>f.code),['000001']);
});
