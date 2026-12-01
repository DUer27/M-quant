import assert from 'node:assert/strict';
import test from 'node:test';
import { equationBlock, renderEstimationModel, replaceMathContent } from '../assets/return-mapping-math.js';
import { renderActivityModelFormula } from '../assets/factor-activity-lab.js';

test('estimation formula is always expanded and identifies the current configuration', () => {
  const html = renderEstimationModel({ method: 'characteristic_fmb', frequency: 'daily', horizon: 5 });
  assert.match(html, /当前配置的估计公式/);
  assert.match(html, /5个交易日/);
  assert.match(html, /arg min/);
  assert.match(html, /保留基底/);
  assert.match(html, /<mi>B<\/mi>/);
  assert.match(html, /<mi>c<\/mi>/);
  assert.match(html, /尚未估计/);
  assert.match(html, /实际收益标签/);
  assert.match(html, /截面不参与估计/);
  assert.match(html, /<details class="rm-equation-notes">/);
  assert.doesNotMatch(html, /<details[^>]*\bopen\b/);
  assert.match(html.replace(/<details class="rm-equation-notes">[\s\S]*?<\/details>/g, ''), /<math[^>]*display="block"/);
  assert.match(renderEstimationModel({ method: 'characteristic_fmb', horizon: 10 }, { dirty: true }), /草稿未保存/);
});

test('direct formula follows the selected model without inventing estimated coefficients', () => {
  const risk = renderEstimationModel({ method: 'risk_premium_fmb', frequency: 'daily', horizon: 20 });
  assert.match(risk, /第一遍估计β/);
  assert.doesNotMatch(risk, /保留基底的逐期最小二乘估计/);
  const local = renderEstimationModel({ method: 'local_surrogate', local: { bandwidth: 1.25 } });
  assert.match(local, /非线性核回归/);
  assert.match(local, /当前为1.25/);
  assert.doesNotMatch(local, /保留基底的逐期最小二乘估计/);
  assert.match(renderEstimationModel({ method: 'characteristic_fmb' }, { estimated: true }), /与当前模型快照一致/);
});

test('activity model shows rank evidence and calendar-aware HAC uncertainty without expanding a detail', () => {
  const config = { windows: [60, 120, 252], policy: { stepDown: 0.2, stepUp: 0.1, weakConfirmations: 2, recoveryConfirmations: 3 } };
  const before = JSON.stringify(config);
  const html = renderActivityModelFormula(config);
  assert.match(html, /活性评价公式/);
  assert.match(html, /10个交易日/);
  assert.match(html, /HAC/);
  assert.match(html, /1\.96/);
  assert.match(html, /9/);
  assert.match(html, /缺失/);
  assert.match(html, /60、120、252/);
  assert.match(html, /0\.2/);
  assert.match(html, /0\.1/);
  assert.match(html, /连续2次/);
  assert.match(html, /连续3次/);
  assert.match(html, /否则目标取上次乘数/);
  assert.match(html, /<details class="rm-equation-notes">/);
  assert.doesNotMatch(html, /<details[^>]*\bopen\b/);
  assert.match(html.replace(/<details class="rm-equation-notes">[\s\S]*?<\/details>/g, ''), /<math[^>]*display="block"/);
  assert.match(renderActivityModelFormula(config, { dirty: true }), /草稿未保存/);
  assert.equal(JSON.stringify(config), before);
});

test('long symbol definitions and notes default to a closed disclosure below the visible equation', () => {
  const html = equationBlock('<mi>x</mi>', [['<mi>x</mi>', '完整符号解释']], { note: '附加注释' });
  assert.match(html, /展开符号说明与注释/);
  assert.match(html, /收起符号说明与注释/);
  assert.match(html, /<details class="rm-equation-notes">/);
  assert.match(html, /<details[\s\S]*完整符号解释[\s\S]*附加注释[\s\S]*<\/details>/);
  assert.ok(html.indexOf('display="block"') < html.indexOf('<details'));
  assert.doesNotMatch(html, /<details[^>]*\bopen\b/);
});

test('a duplicate field change does not replace the clicked notes control', () => {
  let replacements = 0;
  const root = { querySelectorAll: () => [], set innerHTML(value) { replacements += 1; } };
  replaceMathContent(root, 'same draft');
  replaceMathContent(root, 'same draft');
  assert.equal(replacements, 1, 'input followed by blur/change must retain the existing click target');
  replaceMathContent(root, 'changed draft');
  assert.equal(replacements, 2);
});
