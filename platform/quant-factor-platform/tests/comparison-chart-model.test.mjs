import test from 'node:test';
import assert from 'node:assert/strict';
import {METRIC_DEFINITIONS} from '../backtest/spec.mjs';
import {COMPARISON_CHART_GROUPS,comparisonChartModel,comparisonMetricChart,formatComparisonValue} from '../assets/comparison-chart-model.js';
const definition=METRIC_DEFINITIONS.find(item=>item.id==='strategy_return');
const row=(id,value,period='2023')=>({id,runId:id,strategyId:id,strategyName:'仅测试策略 '+id,period,metrics:{strategy_return:value},metricAvailability:{}});
test('正负收益从零基线向两侧绘制，数值及输入保持原样',()=>{
  const rows=[row('a',.12),row('b',-.06),row('c',0)],before=JSON.stringify(rows),chart=comparisonMetricChart(definition,rows);
  assert.ok(chart.zero>0&&chart.zero<100);assert.equal(chart.bars[0].bottom,chart.zero);assert.ok(chart.bars[1].bottom<chart.zero);
  assert.equal(chart.bars[1].negative,true);assert.ok(chart.bars[0].height>chart.bars[1].height);
  assert.equal(chart.bars[2].height,0);assert.equal(chart.bars[2].available,true);assert.equal(chart.bars[2].label,'0.00%');assert.equal(JSON.stringify(rows),before);
});
test('null、缺字段、非有限数值和明确不可用指标不补零',()=>{
  const unavailable=row('f',0);unavailable.metricAvailability.strategy_return={status:'unavailable',reason:'缺少净值'};
  const chart=comparisonMetricChart(definition,[row('a',null),row('b',undefined),row('c',NaN),row('d',Infinity),row('e','0.1'),unavailable]);
  assert.equal(chart.availableCount,0);assert.ok(chart.bars.every(bar=>bar.value===null&&bar.label==='--'));assert.equal(chart.bars.at(-1).reason,'缺少净值');
});
test('全零、全负和全正指标纵轴有效且包含零',()=>{
  for(const values of [[0,0],[-.1,-.3],[.1,.3]]){
    const chart=comparisonMetricChart(definition,values.map((value,index)=>row(String(index),value)));
    assert.ok(chart.ticks.every(tick=>Number.isFinite(tick.value)));assert.ok(chart.zero>=0&&chart.zero<=100);assert.ok(chart.bars.every(bar=>Number.isFinite(bar.height)));
  }
});
test('多年度按分期分别比较，同一运行颜色保持一致',()=>{
  const data={rows:[row('a',.1,'2023'),row('b',.2,'2023'),row('a',.3,'2024'),row('b',.4,'2024')],metrics:METRIC_DEFINITIONS};
  const first=comparisonChartModel(data),second=comparisonChartModel(data,'2024');
  assert.deepEqual(first.periods,['2023','2024']);assert.equal(first.rows.length,2);assert.equal(second.rows.length,2);
  assert.equal(first.rows[0].color,second.rows[0].color);assert.equal(second.rows[0].metrics.strategy_return,.3);assert.equal(comparisonChartModel(data,'unknown').period,'2023');
});
test('所有20个数值指标均有分类，日期区间不作为柱高',()=>{
  const model=comparisonChartModel({rows:[],metrics:METRIC_DEFINITIONS});assert.equal(model.definitions.length,20);
  assert.ok(!model.definitions.some(def=>def.id==='max_drawdown_interval'));
  const ids=new Set(COMPARISON_CHART_GROUPS.flatMap(group=>group.ids||[]));assert.ok(model.definitions.every(def=>ids.has(def.id)));
});
test('新策略及新增数值指标由响应数据自动纳入，不依赖历史策略名单',()=>{
  const custom={id:'future_metric',label:'以后新增指标',unit:'ratio'};
  const model=comparisonChartModel({rows:[{...row('never_saved_before',.2),metrics:{strategy_return:.2,future_metric:3.2}}],metrics:[...METRIC_DEFINITIONS,custom]});
  assert.equal(model.rows[0].strategyId,'never_saved_before');assert.equal(model.definitions.at(-1).id,custom.id);assert.equal(comparisonMetricChart(custom,model.rows).bars[0].value,3.2);
});
test('百分比、次数及风险比率按各自单位格式化',()=>{
  assert.equal(formatComparisonValue({unit:'percent'},-.1234),'-12.34%');assert.equal(formatComparisonValue({unit:'count'},12),'12');
  assert.equal(formatComparisonValue({unit:'ratio'},1.2345),'1.23');assert.equal(formatComparisonValue({unit:'ratio'},null),'--');
});
