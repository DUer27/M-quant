// Explanations only: these functions do not select factors, place trades or change gates.
const obj = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const list = value => Array.isArray(value) ? value : [];
const num = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const fmt = value => num(value) === null ? '缺少数值' : value.toFixed(7).replace(/\.?0+$/, '') || '0';
const near = (a, b) => num(a) !== null && num(b) !== null && Math.abs(a - b) <= 1e-7 * Math.max(1, Math.abs(a), Math.abs(b));
const result = (title, verdict, gates, equations, limitations) => ({ title, verdict, gates, equations, limitations: [...new Set(limitations)] });
const gate = (id, label, status, formula, substitution, reason, source) => ({ id, label, status, formula, substitution, reason, source });
const equation = (formula, substitution, meaning) => ({ formula, substitution, meaning });
function compare(id, label, value, threshold, symbol, source) {
  const known = num(value) !== null && num(threshold) !== null;
  const ok = known && (symbol === '>' ? value > threshold : value >= threshold);
  return gate(id, label, known ? ok ? 'pass' : 'fail' : 'unknown', `${label} ${symbol} 门槛`,
    `${fmt(value)} ${symbol} ${fmt(threshold)}`, known ? ok ? '满足该项已记录条件。' : '未满足该项已记录条件。' : '缺少数值或来源门槛，无法判断。', source);
}
function interval(id, label, value, source) {
  const s = obj(value), mean = num(s.mean), se = num(s.standardError), low = num(s.ciLow), high = num(s.ciHigh);
  const available = mean !== null && se !== null && se >= 0 && low !== null && high !== null && low <= high;
  const valid = available && near(low, mean - 1.96 * se) && near(high, mean + 1.96 * se);
  const reason = !available ? '缺少均值、非负HAC标准误或来源区间，无法核验。' : !valid ? '来源区间与均值及标准误代入不一致，无法核验；不覆盖来源值。' : low > 0 ? '原方向区间全正，满足该项候选统计条件；不是收益保证。' : high < 0 ? '区间全负，支持这个区间内原方向为负向关联；不自动反向。' : '区间包含零，原方向正向证据未达到该项门槛；不能据此断言无效或亏钱。';
  return gate(id, label, valid ? low > 0 ? 'pass' : 'fail' : 'unknown', 'CI_low = mean(RankIC) − 1.96 × SE_HAC > 0',
    `${fmt(mean)} − 1.96 × ${fmt(se)} ≈ ${fmt(mean !== null && se !== null ? mean - 1.96 * se : null)}；来源CI=[${fmt(low)}, ${fmt(high)}]`, reason, `${source}.{mean, standardError, ciLow, ciHigh, hacLag}`);
}

export function explainFactorMath(report, factor) {
  const r = obj(obj(report).report || report);
  const f = obj(typeof factor === 'string' ? list(r.factors).find(item => item.id === factor) : factor);
  const e = obj(f.eligibility), training = obj(e.trainingEvidence), config = obj(r.config), policy = obj(r.candidatePolicy);
  const halves = list(e.halfMeans), a = num(halves[0]), b = num(halves[1]);
  const gates = [compare('training-sample', '训练有效期数', training.count, config.minPeriods, '>=', 'eligibility.trainingEvidence.count; config.minPeriods'),
    compare('training-coverage', '训练覆盖率', e.coverage, policy.trainingCoverageFloor, '>=', 'eligibility.coverage; candidatePolicy.trainingCoverageFloor'),
    interval('training-ci', '训练原方向HAC区间', training, 'eligibility.trainingEvidence'),
    gate('training-halves', '前后半期方向', a === null || b === null ? 'unknown' : a > 0 && b > 0 ? 'pass' : 'fail',
      'mean_first > 0 ∧ mean_second > 0', `${fmt(a)} > 0 ∧ ${fmt(b)} > 0`, a === null || b === null ? '缺少半期均值，无法判断。' : a > 0 && b > 0 ? '两半期均为正，满足该项条件。' : '至少一个半期不为正，未满足稳定性条件。', 'eligibility.halfMeans')];
  const correlations = obj(e.trainingCorrelations), values = Object.values(correlations), limit = num(config.maxCorrelation);
  const tested = Object.hasOwn(e, 'trainingCorrelations');
  const known = tested && limit !== null && values.every(v => num(v) !== null);
  const redundant = known && values.some(v => Math.abs(v) > limit);
  gates.push(gate('training-redundancy', '训练截面冗余', known ? redundant ? 'fail' : 'pass' : e.status === 'redundant' ? 'fail' : 'info',
    '∀已准入因子: mean(|cross_section_rank_corr|) ≤ maxCorrelation', tested ? `${JSON.stringify(correlations)} ≤ ${fmt(limit)}` : '来源未记录已执行的冗余比较',
    known ? values.length ? redundant ? '记录相关性超过已有上限。' : '已记录比较均未超过上限。' : '记录为空：此前没有需比较的已准入因子。' : e.status === 'redundant' ? String(e.reason || '来源记录为冗余剔除，缺少完整比较数值。') : '未记录此项执行结果，不能假定已通过。', 'eligibility.trainingCorrelations; eligibility.status; config.maxCorrelation'));
  for (const w of list(f.windows)) gates.push(interval(`recent-${w.window}-ci`, `近期${fmt(w.window)}期HAC区间（诊断）`, w, `windows[window=${w.window}]`));
  const failed = gates.filter(g => g.id.startsWith('training-') && g.status === 'fail');
  const unknown = gates.some(g => g.id.startsWith('training-') && g.status === 'unknown');
  const qualificationNames = { rejected: '未达训练门槛', redundant: '冗余剔除', disabled: '未启用', insufficient: '训练证据不足' };
  const recorded = e.status === 'candidate' ? '来源训练资格为候选。' : e.status ? `来源训练资格：${qualificationNames[e.status] || e.status}。` : '缺少来源训练资格。';
  const verdict = `${recorded}${failed.length ? `未通过：${failed.map(g => g.label).join('、')}。` : unknown ? '部分训练条件缺少证据，无法完整判断。' : '以上只核对已记录训练条件。'}近期诊断不改写冻结训练资格。`;
  return result(`${f.name || f.id || '因子'}：数学解释`, verdict, gates,
    [equation('RankIC_t = Corr(rank(score_t), rank(forward_return_t))', `训练均值=${fmt(training.mean)}；有效期数=${fmt(training.count)}`, 'RankIC为无量纲排序相关；其均值、标准误和区间用于预测关联诊断。')],
    ['RankIC是无量纲排序相关，不是收益率；不能把0.04读为赚4%。', '置信区间跨零不证明因子永久无效，也不能证明会亏钱。',
      '此处只用来源HAC标准误核验1.96近似区间，不重建HAC；缺少逐日序列时不能恢复依赖结构。',
      '原方向冻结；近期统计不改写历史训练选择。候选条件不等于扣费后组合增量。',
      '未自动进行多重试验、反复监测校正；区间属于来源口径的渐近诊断。', ...list(obj(r.data).limitations).map(String)]);
}

export function explainImportedMath(record) {
  const r = obj(record), policy = obj(r.factor_gate);
  const definitions = [
    ['sample', '样本期数', 'sample_dates', 'min_sample_dates', '>='],
    ['ic', 'RankIC均值', 'rank_ic_mean', 'min_rank_ic', '>='],
    ['t', '来源t值', 'rank_ic_t', 'min_rank_ic_t', '>='],
    ['long-short', '好组减差组', 'long_short_mean', 'min_long_short', '>'],
    ['positive-ratio', '组差为正比例', 'long_short_positive_ratio', 'min_long_short_positive_ratio', '>='],
  ];
  const gates = definitions.map(([id, label, field, threshold, symbol]) => compare(`imported-${id}`, label, r[field], policy[threshold], symbol, `${field}; factor_gate.${threshold}`));
  const failed = gates.filter(g => g.status === 'fail'), unknown = gates.some(g => g.status === 'unknown');
  let verdict = failed.length ? `未通过来源AND门槛：${failed.map(g => g.label).join('、')}。正的好组减差组不能抵消其他未通过条件。` : unknown ? '缺少来源数值或factor_gate，无法判断是否通过。' : '满足所记录的各项条件；不等于未来可获利。';
  const equations = [equation('G = G_sample ∧ G_IC ∧ G_t ∧ G_long_short ∧ G_positive_ratio', gates.map(g => `${g.label}:${g.status}`).join(' ∧ '), '按本地导入准入约定复核：所有条件同时满足才通过；不套用新活性引擎门槛。')];
  const sourceDecision = typeof r.gate_passed === 'boolean' ? r.gate_passed : null;
  const reconstructed = failed.length ? false : unknown ? null : true;
  equations.push(equation('source.gate_passed 与 G_recomputed 分开记录', `来源=${sourceDecision === null ? '未记录/未知' : String(sourceDecision)}；本地复核=${reconstructed === null ? '无法判断' : String(reconstructed)}`, '保留来源gate_passed，不更改原判定；复核使用本地导入准入约定。'));
  if (sourceDecision !== null && reconstructed !== null && sourceDecision !== reconstructed) verdict += '来源判定与本地复核不一致，需复核；不更改来源记录。';
  const mean = num(r.rank_ic_mean), sd = num(r.rank_ic_std), n = num(r.sample_dates);
  if (mean !== null && sd !== null && sd > 0 && n !== null && n > 0) equations.push(equation('t_naive = mean / (sd / √n)', `${fmt(mean)} / (${fmt(sd)} / √${fmt(n)}) ≈ ${fmt(mean / (sd / Math.sqrt(n)))}`, `未修正的独立同分布参考，不替代来源t=${fmt(r.rank_ic_t)}，也不用于更改门槛。`));
  return result(`${r.factor_display_name || r.factor_name || r.factor || '导入因子'}：历史门槛解释`, verdict, gates, equations,
    ['仅使用记录自带factor_gate；缺少门槛时不补默认值。', 'RankIC是无量纲排序相关，不是收益率；分组差和RankIC是不同统计量。',
      '缺少逐日序列时不能重建HAC标准误、有效独立样本数或半期稳定性；不根据汇总值声称已重建。',
      '来源t的修正方法若未记录则无法确认；t_naive仅为未修正参考。', '因子方向与门槛沿用导入记录，不因结果为负自动反向。',
      ...(r.data_policy ? [String(r.data_policy)] : [])]);
}

export function explainSimulationMath(group) {
  const g = obj(group), m = obj(g.metrics), curve = list(g.curve), last = obj(curve.at(-1)), ledger = list(g.ledger);
  const initial = num(m.initialCapital), nav = num(last.nav), reported = num(m.finalNav), cash = num(last.cash), holdings = num(last.holdingsValue);
  const complete = m.valuationComplete !== false && (m.valuationComplete === true || m.missingValuationDays === 0) && (num(m.missingValuationDays) === null || m.missingValuationDays === 0);
  const navKnown = [nav, reported, cash, holdings].every(v => v !== null) && complete;
  const navOK = navKnown && near(cash + holdings, nav) && near(nav, reported);
  const gates = [gate('simulation-nav', '末日净值核账', navKnown ? navOK ? 'pass' : 'fail' : 'unknown', 'V_T = Cash_T + HoldingsValue_T',
    `${fmt(cash)} + ${fmt(holdings)} = ${fmt(cash !== null && holdings !== null ? cash + holdings : null)}；曲线=${fmt(nav)}；汇总=${fmt(reported)}`,
    navKnown ? navOK ? '现金与持仓估值之和与报告末日净值一致。' : '现金、持仓估值或报告末日净值不一致。' : '缺少末日现金/估值/净值，或估值未完成，无法完整核账。', 'curve[-1].{cash,holdingsValue,nav}; metrics.{finalNav,valuationComplete,missingValuationDays}')];
  const ledgerIncomplete = g.ledgerComplete === false;
  const ledgerKnown = !ledgerIncomplete && (ledger.length > 0 || (g.ledgerComplete === true && Array.isArray(g.ledger)));
  const observedLedger = ledger.length > 0 || ledgerKnown;
  let balance = initial, feeTotal = observedLedger ? 0 : null, slipTotal = observedLedger ? 0 : null, cashKnown = initial !== null && cash !== null && ledgerKnown, cashOK = true;
  const units = new Map(); let unitsKnown = ledgerKnown;
  for (const row of ledger) {
    const side = String(row.side || '').toLowerCase(), fee = num(row.fee), amount = num(row.notional), quantity = num(row.units);
    if (fee === null || fee < 0) feeTotal = null; else if (feeTotal !== null) feeTotal += fee;
    const slip = num(row.slippageCost); if (slip === null || slip < 0) slipTotal = null; else if (slipTotal !== null) slipTotal += slip;
    if (!['buy', 'sell'].includes(side) || quantity === null || !row.code) unitsKnown = false;
    else units.set(row.code, (units.get(row.code) || 0) + (side === 'buy' ? quantity : -quantity));
    if (!['buy', 'sell'].includes(side) || amount === null || fee === null || balance === null) { cashKnown = false; balance = null; }
    else { balance += (side === 'buy' ? -amount : amount) - fee; if (num(row.cashAfter) === null) cashKnown = false; else if (!near(balance, row.cashAfter)) cashOK = false; }
  }
  gates.push(gate('simulation-cash', '交易现金核账', cashKnown ? cashOK && near(balance, cash) ? 'pass' : 'fail' : 'unknown', 'Cash_T = V_0 − ΣBuyNotional + ΣSellNotional − Σfee',
    `账本推算=${fmt(balance)}；末日现金=${fmt(cash)}`, cashKnown ? cashOK && near(balance, cash) ? '逐笔现金及末日现金一致；成交价已包含的滑点不再重复扣除。' : '逐笔或末日现金与账本不一致。' : '缺少初始资金、逐笔金额/费用/现金或末日现金，无法完整核账。', 'ledgerComplete; metrics.initialCapital; ledger[].{side,notional,fee,cashAfter}; curve[-1].cash'));
  const feesKnown = ledgerKnown && feeTotal !== null && num(m.totalFees) !== null;
  gates.push(gate('simulation-fees', '显式费用核账', feesKnown ? near(feeTotal, m.totalFees) ? 'pass' : 'fail' : 'unknown', 'Fees = Σledger.fee',
    `${ledgerIncomplete ? '已观察记录费用小计' : '账本费用'}=${fmt(feeTotal)}；汇总费用=${fmt(m.totalFees)}`, ledgerIncomplete ? '账本标记不完整；已观察记录仅为费用小计，不能核验完整合计或作完整成本回补。' : feesKnown ? near(feeTotal, m.totalFees) ? '费用汇总与成交账本一致。' : '费用汇总与账本不一致，不能据汇总作归因。' : '缺少逐笔费用或汇总费用，无法核验；不补零。', 'ledgerComplete; ledger[].fee; metrics.totalFees'));
  const positions = list(g.finalPositions), supplied = Array.isArray(g.finalPositions);
  const positionsKnown = supplied && positions.every(p => num(p.units) !== null && p.code) && unitsKnown;
  const positionMap = new Map(positions.map(p => [p.code, p.units]));
  const positionsOK = positionsKnown && [...new Set([...units.keys(), ...positionMap.keys()])].every(code => near(units.get(code) || 0, positionMap.get(code) || 0));
  const pricesKnown = supplied && positions.every(p => num(p.price) !== null);
  const positionValue = pricesKnown ? positions.reduce((total, p) => total + p.units * p.price, 0) : null;
  gates.push(gate('simulation-positions', '期末持仓核账', positionsKnown && !positionsOK ? 'fail' : !positionsKnown || !pricesKnown || holdings === null ? 'unknown' : near(positionValue, holdings) ? 'pass' : 'fail',
    'units_T = Σbuy_units − Σsell_units; HoldingsValue_T = Σunits_i,T × price_i,T',
    `期末持仓=${supplied ? positions.length : '缺少'}项；逐项估值=${fmt(positionValue)}；曲线持仓估值=${fmt(holdings)}`,
    !positionsKnown ? '缺少完整成交数量或期末持仓，无法核验。' : !positionsOK ? '账本数量与期末持仓不一致。' : !pricesKnown ? '缺少末日持仓价格，无法独立复算；不能用旧成交价代替。' : '数量及期末估值已按所列字段复核。', 'ledgerComplete; ledger[].{code,side,units}; finalPositions[].{code,units,price}; curve[-1].holdingsValue'));
  const pnl = nav !== null && initial !== null ? nav - initial : null;
  const equations = [equation('PnL_net = V_T − V_0', `${fmt(nav)} − ${fmt(initial)} = ${fmt(pnl)}`, '按来源曲线末日净值与初始资金相减；是否完整核账另看各项核验，不将算术相减冒称估值已完整。')];
  const costs = ledgerKnown && feeTotal !== null && slipTotal !== null ? feeTotal + slipTotal : null;
  if (pnl !== null && costs !== null) equations.push(equation('PnL_same_path_addback = PnL_net + Σfee + ΣslippageCost', `${fmt(pnl)} + ${fmt(feeTotal)} + ${fmt(slipTotal)} = ${fmt(pnl + costs)}`, pnl + costs < 0 ? '同一成交路径机械回补已知费用后仍为亏损，费用不足以解释全部损失。' : '同一路径的机械回补比较，不能证明取消成本后仍能按此路径成交。'));
  const auditFail = gates.some(v => v.status === 'fail');
  return result(`${g.name || g.id || '模拟组'}：净损益解释`, pnl === null || !navKnown ? '关键估值或资金数据不足，无法完整解释净损益。' : `${ledgerIncomplete ? '账本标记不完整，无法完整核账。' : ''}${auditFail ? '存在核账差异。' : ''}报告路径${pnl < 0 ? '净亏损' : pnl > 0 ? '净盈利' : '净损益为零'}${fmt(pnl)}；不能据此推断唯一原因。`, gates, equations,
    ['同一成交路径机械回补费用，不是无成本可执行策略的回测；成本变化可能改变现金约束、成交和持仓。',
      '缺少末日持仓价格时不能独立重建持仓估值，不能以成交价充当期末价格；空持仓可核对为零。',
      '不能从亏损推断唯一亏损原因；需另做可比对照才能讨论因子、仓位、市场或成本的贡献。',
      '仅解释复权研究单位模拟，不等于整手、流动性及真实成交验证；未知字段不补零。']);
}

const escape = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
export function renderMathExplanation(value) {
  if (!value || typeof value !== 'object') return '<div class="fa-math-empty">暂无可核验的数学解释。</div>';
  const v = obj(value), names = { pass: '满足', fail: '未满足', unknown: '无法判断', info: '说明' };
  const hasHAC = list(v.gates).some(g => String(g.formula).includes('SE_HAC'));
  const symbols = hasHAC ? '<p class="fa-math-symbols">符号：mean(RankIC) 是所选窗口的平均排序相关；SE_HAC 是考虑时间相关后的均值估计标准误，不是收益率或 IC 本身的标准差；1.96 用于双侧 95% 正态近似置信区间，未代替多重检验校正。</p>' : '';
  return `<section class="fa-math-explanation"><h4 class="fa-math-title">${escape(v.title)}</h4><p class="fa-math-verdict">${escape(v.verdict)}</p>${symbols}${list(v.gates).map(g => {
    const status = Object.hasOwn(names, g.status) ? g.status : 'unknown';
    return `<div class="fa-math-gate fa-math-${status}"><strong>${escape(g.label)} · ${names[status]}</strong><div class="fa-math-formula">${escape(g.formula)}</div><div class="fa-math-substitution">${escape(g.substitution)}</div><p class="fa-math-reason">${escape(g.reason)}</p><details class="fa-math-source"><summary>核对来源字段</summary><code>${escape(g.source)}</code></details></div>`;
  }).join('')}${list(v.equations).map(e => `<div class="fa-math-equation"><div class="fa-math-formula">${escape(e.formula)}</div><div class="fa-math-substitution">${escape(e.substitution)}</div><p>${escape(e.meaning)}</p></div>`).join('')}<ul class="fa-math-limitations">${list(v.limitations).map(x => `<li>${escape(x)}</li>`).join('')}</ul></section>`;
}
