import test from 'node:test';
import assert from 'node:assert/strict';
import {runtimeError} from '../backtest/runtime-error.mjs';
import {runtimeErrorsMarkup} from '../assets/runtime-errors.js';
import {comparisonEligibility} from '../assets/live-comparison-selection.js';

test('本次异常保留类型、错误码与真实文件行号，移除项目绝对路径',()=>{
  const error=Object.assign(new TypeError('缺少字段 close'),{code:'BAR_FIELD_REQUIRED'});
  error.stack='TypeError: 缺少字段 close\n    at readBar (C:\\private\\project\\backtest\\engine.mjs:42:9)';
  const details=runtimeError(error,{projectRoot:'C:\\private\\project',strategyId:'some_strategy'});
  assert.equal(details.name,'TypeError');assert.equal(details.code,'BAR_FIELD_REQUIRED');assert.equal(details.strategyId,'some_strategy');
  assert.match(details.traceback,/backtest\/engine\.mjs:42:9/);assert.doesNotMatch(details.traceback,/private/);
});

test('异常展示直接包含错误码及堆栈，策略名称和消息按文本转义',()=>{
  const html=runtimeErrorsMarkup([{displayName:'<script>策略</script>',error:{name:'SyntaxError',code:'INVALID_RULE',message:'<img src=x onerror=alert(1)>',traceback:'at strategy.mjs:12:3'}}]);
  assert.match(html,/SyntaxError \[INVALID_RULE\]/);assert.match(html,/strategy\.mjs:12:3/);
  assert.doesNotMatch(html,/<script>|<img /);assert.match(html,/&lt;script&gt;/);
});

test('数据目录与代码目录不同时，仍使用代码相对路径和真实行号',()=>{
  const details=runtimeError(Error('本次执行失败'),{projectRoot:'/separate-data-root'});
  assert.match(details.traceback,/platform\/quant-factor-platform\/tests\/runtime-error\.test\.mjs:\d+/);
  assert.doesNotMatch(details.traceback,/file:\/\/\//);
});

test('列表不复述旧错误或提前判定区间不可运行',()=>{
  for(const availableRange of [null,{start:'2026-11-02',end:'2026-11-27'}]){
    const status=comparisonEligibility({id:'strategy',canRunBacktest:false,reason:'过期失败原因',availableRange},{start:'2023-01-01',end:'2025-12-31'});
    assert.equal(status.enabled,true);assert.doesNotMatch(status.reason,/过期失败原因|超出|不支持|不能/);
  }
});
