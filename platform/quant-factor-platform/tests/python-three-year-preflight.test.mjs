import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {inspectPythonThreeYear} from '../backtest/python-three-year-preflight.mjs';
import {createPythonBacktestService} from '../backtest/python-service.mjs';
import {inspectThreeYearInputs} from '../backtest/three-year-inputs.mjs';
import {writeLongSnapshotFixture} from './fixtures/long-snapshot-fixture.mjs';
import {pythonProduct} from './fixtures/python-strategy-fixture.mjs';

const period={start:'2023-01-03',end:'2023-01-06',endPolicy:'explicit'};
function fixture(t){
  const projectRoot=mkdtempSync(join(tmpdir(),'mq-python-static-'));
  t.after(()=>rmSync(projectRoot,{recursive:true,force:true}));
  writeLongSnapshotFixture(projectRoot);
  return projectRoot;
}
function published(body,requirements={}){
  const raw={...pythonProduct(body,'demo'),source:{module:'quant-engineer',productId:'p'},requirements};
  return {...raw,poolEntry:{id:raw.id,sourceProductId:'p',definitionSha256:createHash('sha256').update(JSON.stringify(raw)).digest('hex')}};
}
const code=s=>'from mquant_api import get_history as hist\nraise Exception("不应执行源码")\ndef handle_data(c,d):\n    '+s;
test('只读检查别名、日期和窗口，保留运行时依赖检查，不执行源码',t=>{
  const projectRoot=fixture(t);
  const definition=published(code('hist("sh.600000",["close"],5)'),{packages:[{name:'testpkg',version:'1.0'}]});
  const audit=inspectPythonThreeYear({projectRoot,definition,period});
  assert.equal(audit.passed,true,JSON.stringify(audit));
  assert.equal(audit.tradingDays,4);
  assert.equal(audit.dependenciesChecked,false);
  assert.equal(audit.backtestExecuted,false);
  assert.equal(audit.maxLookback,5);
  assert.deepEqual(audit.historyFields,['close']);
  assert.equal(audit.packages[0].name,'testpkg');
  assert.equal(inspectPythonThreeYear({projectRoot,definition}).blockers[0].code,'ANNUAL_CALENDAR_REQUIRED');
  definition.name='篡改';
  assert.equal(inspectPythonThreeYear({projectRoot,definition,period}).blockers[0].code,'STRATEGY_SNAPSHOT_CHANGED');
});
test('拒绝不支持的频率、财务、资金、复权、超长窗口和不匹配股票池',t=>{
  const projectRoot=fixture(t);
  for(const [line,expected] of [
    ['hist("sh.600000",["close"],8,frequency="1m")','CAPABILITY_UNAVAILABLE'],
    ['hist("sh.600000",["close"],8,adjust="pre")','CAPABILITY_UNAVAILABLE'],
    ['hist("sh.600000",["net_pct_main"],1)','FIELD_UNAVAILABLE'],
    ['hist("sh.600000",["close"],9999)','INSUFFICIENT_WARMUP'],
    ['get_fundamentals([],[])','CAPABILITY_UNAVAILABLE'],
    ['get_universe("csi300")','HISTORICAL_UNIVERSE_REQUIRED']]){
    const audit=inspectPythonThreeYear({projectRoot,period,definition:published(code(line))});
    assert.equal(audit.blockers[0]?.code,expected);
  }
  const declared=published(code('pass'),{capabilities:['get_money_flow']});
  assert.equal(inspectPythonThreeYear({projectRoot,period,definition:declared}).blockers[0].code,'CAPABILITY_UNAVAILABLE');
});
test('目录、单条检查与创建入口均在创建任务前阻断，快照源码不写入目录响应',t=>{
  const projectRoot=fixture(t),definition=published(code('hist("sh.600000",["net_pct_main"],1)'));
  const catalog={id:definition.id,name:definition.name,kind:definition.kind,poolEntry:definition.poolEntry};
  const report=inspectThreeYearInputs(projectRoot,[catalog],{definitions:[definition]});
  assert.equal(report.ready,0);
  // 此基础夹具使用全部工作日，并非交易日历；两类原因都应列明。
  assert.deepEqual(report.strategies[0].pythonInputCheck.blockers.map(b=>b.code),['ANNUAL_CALENDAR_REQUIRED','FIELD_UNAVAILABLE']);
  assert(!JSON.stringify(report).includes('不应执行源码'));
  const svc=createPythonBacktestService({projectRoot,getDefinitions:()=>[definition]});
  const check=svc.preflight({strategyId:definition.id,...period});
  assert.equal(check.canRunBacktest,false);
  assert.match(check.blockers[0].message,/net_pct_main/);
  assert.throws(()=>svc.create({strategy:{id:definition.id},period,universe:{id:'all_a'}}),/net_pct_main/);
  assert.deepEqual(readdirSync(join(projectRoot,'outputs/core-backtest/runs')),[]);
});
