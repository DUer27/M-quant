import { equationBlock } from './return-mapping-math.js';

const mi = value => `<mi>${value}</mi>`;
const mn = value => `<mn>${value}</mn>`;
const mo = value => `<mo>${value}</mo>`;
const row = (...values) => `<mrow>${values.join('')}</mrow>`;
const sub = (value, index) => `<msub>${value}${index}</msub>`;
const sup = (value, power) => `<msup>${value}${power}</msup>`;
const frac = (a, b) => `<mfrac>${a}${b}</mfrac>`;
const bar = value => `<mover accent="true">${value}${mo('¯')}</mover>`;
const par = value => row(mo('('), value, mo(')'));
const call = (name, value) => row(`<mi mathvariant="normal">${name}</mi>`, par(value));
const indexed = (name, index) => sub(mi(name), mi(index));
const sum = (from, to, value) => row(`<munderover>${mo('∑')}${from}${to}</munderover>`, value);
const lines = expressions => `<mtable columnalign="left" rowspacing="0.65em">${expressions.map(value => `<mtr><mtd>${value}</mtd></mtr>`).join('')}</mtable>`;
const safeNumber = (value, fallback) => typeof value === 'number' && Number.isFinite(value) ? value : fallback;

// Presentation of the fixed 10-day primary model in factor_activity_engine.py.
export function activityModelMath(config = {}) {
  const ic = indexed('IC', 't'), mean = bar(mi('IC')), count = mi('n'), span = mi('W');
  const observed = indexed('M', 't'), residual = indexed('u', 't');
  const dateSum = value => sum(row(mi('t'), mo('='), mn(1)), span, value);
  const rank = value => call('rank', value);
  const se = sub(mi('SE'), mi('HAC'));
  const rankIC = row(ic, mo('='), call('Corr', row(rank(indexed('s', 'i,t')), mo(','), rank(sup(indexed('R', 'i,t'), par(mn(10)))))));
  const validSum = row(`<munder>${mo('∑')}${row(mi('t'), mo(':'), observed, mo('='), mn(1))}</munder>`, ic);
  const average = row(count, mo('='), dateSum(observed), mo(','), mean, mo('='), frac(validSum, count));
  const cases = row(residual, mo('='), mo('{'), `<mtable columnalign="left"><mtr><mtd>${row(ic, mo('−'), mean)}</mtd><mtd>${row(observed, mo('='), mn(1))}</mtd></mtr><mtr><mtd>${mn(0)}</mtd><mtd>${row(observed, mo('='), mn(0))}</mtd></mtr></mtable>`);
  const covariance = sum(row(mi('t'), mo('='), mi('ℓ'), mo('+'), mn(1)), span, row(residual, indexed('u', 't−ℓ')));
  const correction = row(dateSum(sup(residual, mn(2))), mo('+'), mn(2), sum(row(mi('ℓ'), mo('='), mn(1)), mn(9), row(par(row(mn(1), mo('−'), frac(mi('ℓ'), mn(10)))), covariance)));
  const uncertainty = row(se, mo('='), `<msqrt>${frac(call('max', row(mn(0), mo(','), correction)), sup(count, mn(2)))}</msqrt>`);
  const interval = row(mi('CI'), mo('='), mean, mo('±'), mn('1.96'), se);
  const previous = indexed('m', 'k−1'), target = sup(indexed('m', 'k'), mo('∗'));
  const weight = row(indexed('m', 'k'), mo('='), call('clip', row(previous, mo('+'), call('clip', row(target, mo('−'), previous, mo(','), mo('−'), indexed('d', 'down'), mo(','), indexed('d', 'up'))), mo(','), mn(0), mo(','), mn(1))));
  const policy = config.policy || {};
  const windows = (Array.isArray(config.windows) ? config.windows : []).filter(value => typeof value === 'number' && Number.isFinite(value));
  return equationBlock(lines([rankIC, average, cases, uncertainty, interval, weight]), [
    [indexed('s', 'i,t'), '股票i在t日的因子分数，方向固定；只比较当期分数和未来收益均有效的股票。'],
    [sup(indexed('R', 'i,t'), par(mn(10))), '主预测期为10个交易日的收益标签：t收盘形成信号，t+1开盘进入，t+10收盘退出。'],
    [ic, '当期截面秩相关（RankIC），衡量排序能力，不等于组合绝对收益。'],
    [span, `按交易日历保留的评价窗口长度；当前分别为${windows.join('、') || '60、120、252'}个交易日，各窗口单独计算。`],
    [observed, '当期标签已成熟且IC有效时为1，否则为0；缺失日期保留原日历位置。求和仅累加有效IC，缺失项贡献为0。'],
    [count, '窗口内有效IC数量；不能把重叠的10日标签视作相互独立的样本。'],
    [residual, '有效日期取IC减去有效样本均值；缺失日期直接置0，不压缩时间间隔。'],
    [mi('ℓ'), '日历滞后阶数；10日主预测期用9阶HAC及Bartlett权重。超出窗口的空求和为0。'],
    [se, '考虑时间相关性的均值标准误；有效观测不足2期时不输出区间。'],
    [mi('CI'), '正态近似95%置信区间；不证明未来一定有效，也不替代训练准入和模拟验证。'],
    [row(indexed('m', 'k'), mo(','), target), '第k次周度复核后的权重乘数与本次执行目标：最新成熟证据到达本次期望日期、晚于上次确认且样本充足时，CI上界连续确认低于0则目标为0，下界连续确认高于0则为1；否则目标取上次乘数，保持不动。只适用于训练已入池因子。'],
    [row(indexed('d', 'down'), mo(','), indexed('d', 'up')), `每次降权及恢复步幅，当前分别为${safeNumber(policy.stepDown, 0.2)}、${safeNumber(policy.stepUp, 0.1)}；走弱确认需连续${safeNumber(policy.weakConfirmations, 2)}次，恢复确认需连续${safeNumber(policy.recoveryConfirmations, 3)}次周度复核。`],
    [call('clip', row(mi('x'), mo(','), mi('l'), mo(','), mi('u'))), '将x限制在下界l与上界u之间。'],
  ], { label: '10日RankIC、保留缺期日历的HAC标准误、近似置信区间及每周渐进调权', note: '活性评价使用10日主预测期，5日和20日只作辅助检验；收益映射模块的预测期限独立配置。这里展示计算规则，不自动保存参数或重新运行研究。' });
}
