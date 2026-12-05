import test from 'node:test';
import assert from 'node:assert/strict';
import {afterHoursApplicability,classifyAfterHours,aggregateAfterHours,summarizeAfterHours} from '../after-hours-policy.mjs';
import {aggregateUnifiedMonths} from '../paper-unified-history.mjs';
import {terminal} from './paper-terminal-harness.mjs';

const bar=(d,extra={})=>({d,o:10,h:11,l:9,c:10,v:286.39,amount:286390,...extra});
test('applicability follows board and historical implementation date',()=>{
  for(const code of ['000001','600519']){
    assert.equal(afterHoursApplicability(code,'2023-09-13'),'not_applicable');
    assert.equal(afterHoursApplicability(code,'2026-07-03'),'not_applicable');
    assert.equal(afterHoursApplicability(code,'2026-07-06'),'applicable');
  }
  for(const code of ['300001','301001','302132','688981'])assert.equal(afterHoursApplicability(code,'2023-09-13'),'applicable');
  assert.equal(afterHoursApplicability('920025','2024-12-31'),'not_applicable');
  assert.equal(afterHoursApplicability('920025','2026-07-03'),'not_applicable');
  assert.equal(afterHoursApplicability('920025','2026-12-04'),'unverified');
});
test('explicit source zero, known nonzero, missing and inapplicable remain distinct',()=>{
  const rows=[classifyAfterHours('000001',bar('2023-09-13')),
    classifyAfterHours('300001',bar('2023-09-13')),
    classifyAfterHours('300001',bar('2023-09-14',{afterHoursVolume:0,afterHoursAmount:0})),
    classifyAfterHours('300001',bar('2023-09-15',{afterHoursVolume:286.39,afterHoursAmount:286390}))];
  assert.deepEqual(rows.map(r=>r.afterHoursStatus),['not_applicable','pending','zero','reported']);
  assert.deepEqual(summarizeAfterHours(rows),{reported:1,zero:1,notApplicable:1,pending:1,unverified:0,total:4,known:2,applicable:3});
  const unverified=summarizeAfterHours([classifyAfterHours('920025',bar('2026-12-04'))]);
  assert.equal(unverified.applicable,0);assert.equal(unverified.unverified,1);
  assert.equal(classifyAfterHours('300001',{...rows[1],afterHoursVolume:0,afterHoursAmount:0}).afterHoursReason,undefined);
});
test('mixed launch periods exclude inapplicable days and never sum partial source coverage',()=>{
  const rows=[classifyAfterHours('000001',bar('2026-07-03')),
    classifyAfterHours('000001',bar('2026-07-06',{afterHoursVolume:286.39,afterHoursAmount:286390})),
    classifyAfterHours('000001',bar('2026-07-07',{afterHoursVolume:0,afterHoursAmount:0}))];
  assert.equal(aggregateAfterHours(rows).afterHoursVolume,286.39);
  const month=aggregateUnifiedMonths(rows)[0];assert.equal(month.afterHoursAmount,286390);assert.equal(month.afterHoursCounts.notApplicable,1);
  assert.equal(aggregateAfterHours([...rows,classifyAfterHours('000001',bar('2026-07-08'))]).afterHoursAmount,null);
  assert.equal(aggregateAfterHours(rows.slice(0,1)).afterHoursStatus,'not_applicable');
  const t=terminal();t.context.rows=rows.map(r=>({...r,date:new Date(r.d+'T12:00:00')}));
  const combined=t.run('aggregate(rows,()=>"one")[0]');
  assert.equal(combined.afterHoursVolume,286.39);assert.equal(combined.afterHoursCounts.notApplicable,1);
});
test('actual tooltip scripts explain all four states without inventing zeros',()=>{
  const t=terminal();
  for(const [code,input,label] of [
    ['000001',bar('2023-09-13'),'不适用'],['300001',bar('2023-09-13'),'待补采'],
    ['300001',bar('2023-09-14',{afterHoursVolume:0,afterHoursAmount:0}),'真实0'],
    ['300001',bar('2023-09-15',{afterHoursVolume:286.39,afterHoursAmount:286390}),'已取得']]){
    t.context.row=classifyAfterHours(code,input);
    const html=t.run('tradingExtraTip(row)');assert.ok(html.includes(label));assert.doesNotMatch(html,/NaN|undefined/);
    if(label==='待补采'||label==='不适用')assert.doesNotMatch(html,/<b>0手/);
  }
});
test('coverage labels exclude unverified eligibility from the applicable denominator',()=>{
  const t=terminal();t.context.coverage=summarizeAfterHours([classifyAfterHours('920025',bar('2026-12-04'))]);
  const text=t.run('afterHoursCoverageText(coverage)');
  assert.match(text,/0\/0个适用日/);assert.match(text,/待补采0日/);assert.match(text,/适用性待核实1日/);
});
