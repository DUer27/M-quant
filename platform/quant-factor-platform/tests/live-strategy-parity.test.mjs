import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';import {join,resolve} from 'node:path';import {tmpdir} from 'node:os';import {spawnSync} from 'node:child_process';
import {prepareLiveHistories,appendLiveQuotes} from '../live-strategy-history.mjs';
import {calculateLiveFactors} from '../live-strategy-factors.mjs';
import {makeLiveTestHistory,liveTestBatch,LIVE_TEST_CODES,parseLiveTestCsv} from './fixtures/live-strategy-fixture.mjs';

test('盘中核心7因子及OHLCV9因子与Python原表达式独立对照一致',()=>{
  const project=resolve(import.meta.dirname,'../../..'),root=mkdtempSync(join(tmpdir(),'mquant-live-factor-parity-'));
  try{
    makeLiveTestHistory(root);const prepared=prepareLiveHistories({projectRoot:root,codes:LIVE_TEST_CODES,sessionDate:'2026-12-02',parseCsv:parseLiveTestCsv});
    const input=appendLiveQuotes(prepared,liveTestBatch('2026-12-02T05:40:00Z'),{codes:LIVE_TEST_CODES,provider:'sina',now:'2026-12-02T05:40:02Z'});
    const python=[process.env.PYTHON,process.env.LOCALAPPDATA&&join(process.env.LOCALAPPDATA,'Programs/Python/Python313/python.exe'),process.env.USERPROFILE&&join(process.env.USERPROFILE,'.cache/codex-runtimes/codex-primary-runtime/dependencies/python/python.exe')].filter(Boolean).find(existsSync)||'python';
    const reference=spawnSync(python,[join(project,'tools/check_live_factor_parity.py')],{input:JSON.stringify(input),encoding:'utf8',timeout:25000,maxBuffer:4e6,env:{...process.env,PYTHONIOENCODING:'utf-8',PYTHONDONTWRITEBYTECODE:'1'}});
    assert.equal(reference.status,0,reference.stderr||reference.error?.message);const expected=JSON.parse(reference.stdout);
    for(const [strategyId,key]of [['core_volume_price_trend_v1','core'],['ak_volume_trend_quality_combo','ohlcv']]){
      const actual=calculateLiveFactors(input.histories,{strategyId,sessionDate:input.sessionDate,turnover:input.turnover});
      for(const row of actual)for(const [factor,value]of Object.entries(expected[key][row.code]))assert.ok(Math.abs(row.values[factor]-value)<1e-12,`${strategyId} ${row.code} ${factor}: ${row.values[factor]} != ${value}`);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});
