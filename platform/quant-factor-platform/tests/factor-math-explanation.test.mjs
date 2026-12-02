import test from 'node:test';
import assert from 'node:assert/strict';
const math = await import('../assets/factor-math-explanation.js').catch(e => { if (e.code === 'ERR_MODULE_NOT_FOUND') return {}; throw e; });
const run = (name, ...args) => { assert.equal(typeof math[name], 'function', `${name} must expose requested behavior`); return math[name](...args); };
const gate = (value, id) => { const g = value.gates.find(x => x.id === id); assert.ok(g, `missing gate ${id}`); return g; };
const report = { candidatePolicy: { trainingCoverageFloor: .6 }, config: { minPeriods: 40, maxCorrelation: .9, factors: [{ id: 'reversal', direction: -1, enabled: true }] }, training: { status: 'candidate_frozen', end: '2025-02-20', holdoutStart: '2025-03-21', eligibleFactors: [] }, data: { limitations: ['静态当前成分，存在选择偏差。', '回溯复权研究口径。'] } };
const reversal = { id: 'reversal', name: '短期反转', eligibility: { status: 'rejected', coverage: 1, halfMeans: [.027649036301427274, .058864806652851896], trainingEvidence: { count: 252, mean: .04325692147713958, standardError: .02755976744206093, ciLow: -.010760222709299834, ciHigh: .09727406566357899, hacLag: 9 } }, windows: [{ window: 60, count: 60, mean: .04190120555704643, standardError: .05291669827968564, ciLow: -.06181552307113743, ciHigh: .14561793418523028, hacLag: 9 }] };
const imported = { factor_name: 'csi300_index_growth_medium_trend', factor_display_name: '沪深300指数增长中期趋势', sample_dates: 1500, rank_ic_mean: -.02364440532196416, rank_ic_std: .20383737795510004, rank_ic_t: -4.492521880021269, long_short_mean: .008230546648888858, long_short_positive_ratio: .5282051282051282, gate_passed: false, factor_gate: { min_sample_dates: 120, min_rank_ic: .015, min_rank_ic_t: 2, min_long_short: 0, min_long_short_positive_ratio: .53 }, data_policy: '静态指数成分、等权基准。' };
const simulation = { name: '研究模拟', metrics: { initialCapital: 1000, finalNav: 890, totalReturn: -.11, totalFees: 10, slippageCost: 2, totalCosts: 12, valuationComplete: true }, curve: [{ date: '2026-11-30', nav: 890, cash: 890, holdingsValue: 0 }], finalPositions: [], ledger: [{ date: '2026-11-29', code: 'A', side: 'buy', units: 5, price: 100, notional: 500, fee: 5, slippageCost: 1, cashAfter: 495 }, { date: '2026-11-30', code: 'A', side: 'sell', units: 5, price: 80, notional: 400, fee: 5, slippageCost: 1, cashAfter: 890 }] };

test('rendered HAC explanation defines uncertainty symbols and keeps technical provenance expandable', () => {
 const html=run('renderMathExplanation',run('explainFactorMath',report,reversal));
 assert.match(html,/均值估计.*标准误/);
 assert.match(html,/95%.*正态近似/);
 assert.match(html,/<details[^>]*class="fa-math-source"/);
 assert.match(html,/核对来源字段/);
});

test('positive mean with zero-crossing HAC interval fails only applicable CI gate', () => {
 const v = run('explainFactorMath', report, reversal);
 assert.equal(gate(v,'training-ci').status,'fail');
 for (const id of ['training-halves','training-sample','training-coverage']) assert.equal(gate(v,id).status,'pass');
 assert.match(gate(v,'training-ci').substitution,/0\.0432569.*1\.96.*0\.0275598.*-0\.0107602/);
 assert.match(gate(v,'training-ci').reason,/证据.*未达|未达到.*证据/);
 assert.match(v.limitations.join(' '),/RankIC.*不是收益率/);
 assert.match(v.limitations.join(' '),/不证明.*无效/);
});
test('entirely negative interval supports interval-specific negative association without reversing direction', () => {
 const f = structuredClone(reversal); Object.assign(f.eligibility.trainingEvidence,{mean:-.08,standardError:.02,ciLow:-.1192,ciHigh:-.0408});
 const v = run('explainFactorMath',report,f);
 assert.match(gate(v,'training-ci').reason,/区间全负|整个区间.*负/);
 assert.match(JSON.stringify(v),/原方向|冻结/);
 assert.doesNotMatch(v.verdict,/应该反向|永久无效|必然亏/);
});
test('positive interval cannot hide a negative half-period mean', () => {
 const f = structuredClone(reversal); Object.assign(f.eligibility.trainingEvidence,{mean:.1,standardError:.02,ciLow:.0608,ciHigh:.1392}); f.eligibility.halfMeans=[.21,-.01];
 const v=run('explainFactorMath',report,f);
 assert.equal(gate(v,'training-ci').status,'pass'); assert.equal(gate(v,'training-halves').status,'fail'); assert.match(v.verdict,/前后半期|半期/);
});
test('positive recent evidence does not rewrite rejected training eligibility', () => {
 const f=structuredClone(reversal); f.id='volatility'; f.eligibility.halfMeans=[.0539,-.0207]; f.windows=[{window:60,count:60,mean:.26247365730074246,standardError:.05755452402586558,ciLow:.14966679021004592,ciHigh:.375280524391439,hacLag:9}];
 const v=run('explainFactorMath',report,f); assert.equal(gate(v,'recent-60-ci').status,'pass'); assert.equal(gate(v,'training-ci').status,'fail'); assert.match(v.verdict,/训练/); assert.match(JSON.stringify(v),/近期.*不.*改写|不.*改写.*训练/);
});
test('reported CI inconsistent with mean and SE is flagged instead of replaced', () => {
 const f=structuredClone(reversal); f.eligibility.trainingEvidence.ciLow=.3;
 const v=run('explainFactorMath',report,f); assert.equal(gate(v,'training-ci').status,'unknown'); assert.match(gate(v,'training-ci').reason,/不一致|无法核验/); assert.match(gate(v,'training-ci').source,/ciLow/);
});
test('null and blank training fields stay unknown rather than becoming zero', () => {
 const v=run('explainFactorMath',{}, {name:'缺失',eligibility:{trainingEvidence:{mean:null,standardError:'',ciLow:null,ciHigh:null},halfMeans:[null,'']}});
 for(const id of ['training-ci','training-halves','training-sample','training-coverage']) assert.equal(gate(v,id).status,'unknown'); assert.match(JSON.stringify(v),/无法判断|缺少/); assert.doesNotMatch(gate(v,'training-ci').substitution,/= 0(?:\D|$)/);
});
test('imported AND gate uses recorded thresholds despite positive long-short returns', () => {
 const v=run('explainImportedMath',imported);
 for(const [id,want] of [['sample','pass'],['ic','fail'],['t','fail'],['long-short','pass'],['positive-ratio','fail']]) assert.equal(gate(v,`imported-${id}`).status,want);
 assert.match(gate(v,'imported-positive-ratio').substitution,/0\.5282051.*0\.53/); assert.match(JSON.stringify(v),/∧/); assert.match(v.verdict,/未通过/);
});
test('missing imported factor_gate never borrows new-engine or fallback thresholds', () => {
 const x={...imported}; delete x.factor_gate; const v=run('explainImportedMath',x);
 assert.ok(v.gates.every(x=>x.status==='unknown')); assert.match(v.verdict,/无法判断/); assert.match(v.limitations.join(' '),/factor_gate/);
});
test('naive t is separate from source t and missing daily sequence cannot recreate HAC', () => {
 const v=run('explainImportedMath',imported); const eq=v.equations.find(x=>x.formula.includes('t_naive'));
 assert.ok(eq); assert.match(eq.meaning,/未修正.*参考/); assert.match(gate(v,'imported-t').substitution,/-4\.4925219/); assert.match(v.limitations.join(' '),/缺少逐日.*不能.*HAC/); assert.match(v.limitations.join(' '),/有效独立样本|半期稳定/);
});
test('imported threshold equality keeps strict long-short and inclusive other comparisons', () => {
 const v=run('explainImportedMath',{...imported,sample_dates:120,rank_ic_mean:.015,rank_ic_t:2,long_short_mean:0,long_short_positive_ratio:.53,gate_passed:true}); assert.equal(gate(v,'imported-long-short').status,'fail'); assert.ok(v.gates.filter(x=>x.id!=='imported-long-short').every(x=>x.status==='pass'));
});
test('simulation reconciles ledger fees and cash before explaining net loss', () => {
 const v=run('explainSimulationMath',simulation); for(const id of ['simulation-nav','simulation-cash','simulation-fees']) assert.equal(gate(v,id).status,'pass');
 assert.match(v.equations.find(x=>x.formula.includes('PnL_net')).substitution,/890.*1000.*-110/); assert.match(JSON.stringify(v),/-98/); assert.match(v.verdict,/亏损/); assert.match(JSON.stringify(v),/费用.*不足以解释|回补.*仍.*亏损/); assert.match(v.limitations.join(' '),/同一成交路径/); assert.match(v.limitations.join(' '),/不能.*唯一.*原因|不.*唯一.*因果/);
});
test('reported fee mismatch is caught against ledger amounts', () => {
 const g=structuredClone(simulation); g.metrics.totalFees=500; const v=run('explainSimulationMath',g); assert.equal(gate(v,'simulation-fees').status,'fail'); assert.match(gate(v,'simulation-fees').substitution,/10.*500/);
});
test('missing simulation data stays unknown even when totalReturn exists', () => {
 const v=run('explainSimulationMath',{metrics:{totalReturn:-.1},curve:[],ledger:[]}); for(const id of ['simulation-nav','simulation-cash','simulation-fees']) assert.equal(gate(v,id).status,'unknown'); assert.match(v.verdict,/无法|不足/);
});
test('final open positions without terminal prices cannot use transaction prices', () => {
 const v=run('explainSimulationMath',{metrics:{initialCapital:1000,finalNav:1100,valuationComplete:true},curve:[{nav:1100,cash:500,holdingsValue:600}],finalPositions:[{code:'A',units:5}],ledger:[{code:'A',side:'buy',units:5,price:100,notional:500,fee:0,cashAfter:500}]}); assert.equal(gate(v,'simulation-positions').status,'unknown'); assert.match(v.limitations.join(' '),/末日.*价格|期末.*价格/);
});
test('entrypoints preserve inputs and provide complete public result shapes', () => {
 const input=[structuredClone(report),structuredClone(reversal),structuredClone(imported),structuredClone(simulation)]; const before=JSON.stringify(input);
 for(const v of [run('explainFactorMath',input[0],input[1]),run('explainImportedMath',input[2]),run('explainSimulationMath',input[3])]) { assert.deepEqual(Object.keys(v).sort(),['equations','gates','limitations','title','verdict']); assert.ok(v.gates.every(x=>['id','label','status','formula','substitution','reason','source'].every(k=>Object.hasOwn(x,k)))); }
 assert.equal(JSON.stringify(input),before);
});
test('renderer shows visible formulas and escapes all external text', () => {
 const attack='<img src=x onerror="alert(1)">'; const html=run('renderMathExplanation',{title:attack,verdict:attack,gates:[{id:attack,label:attack,status:attack,formula:'CI_low = mean − 1.96 × SE',substitution:attack,reason:attack,source:attack}],equations:[{formula:attack,substitution:attack,meaning:attack}],limitations:[attack]});
 assert.doesNotMatch(html,/<img|<script|class="[^"]*onerror/); assert.match(html,/&lt;img/); assert.match(html,/fa-math-/); assert.match(html,/CI_low = mean − 1\.96 × SE/);
});
test('renderer tolerates no explanation without leaking undefined null or NaN', () => {
 const html=run('renderMathExplanation',null); assert.doesNotMatch(html,/undefined|null|NaN/); assert.match(html,/缺少|无法|暂无/);
});

test('missing recorded coverage floor is unknown rather than a silent 60 percent fallback', () => {
 const r=structuredClone(report); delete r.candidatePolicy; const v=run('explainFactorMath',r,reversal); assert.equal(gate(v,'training-coverage').status,'unknown');
});

test('imported source decision remains distinct when AND reconstruction disagrees', () => {
 const v=run('explainImportedMath',{...imported,gate_passed:true});
 assert.match(v.verdict,/来源.*不一致.*需复核|需复核.*来源/);
 const eq=v.equations.find(x=>x.formula.includes('gate_passed'));
 assert.ok(eq); assert.match(eq.substitution,/true/); assert.match(eq.meaning,/不更改|保留来源/);
});
test('null source gate_passed never implies the original import passed', () => {
 const v=run('explainImportedMath',{...imported,gate_passed:null,sample_dates:120,rank_ic_mean:.015,rank_ic_t:2,long_short_mean:.001,long_short_positive_ratio:.53});
 const eq=v.equations.find(x=>x.formula.includes('gate_passed')); assert.ok(eq); assert.match(eq.substitution,/未记录|未知/); assert.doesNotMatch(v.verdict,/来源.*已通过/);
});
test('known final position quantity mismatch fails even when final prices are missing', () => {
 const g=structuredClone(simulation); g.finalPositions=[{code:'A',units:1}];
 const v=run('explainSimulationMath',g); assert.equal(gate(v,'simulation-positions').status,'fail'); assert.match(gate(v,'simulation-positions').reason,/数量.*不一致/);
});

test('missing explicit valuation completeness does not imply a fully auditable net value', () => {
 const g=structuredClone(simulation); delete g.metrics.valuationComplete;
 const v=run('explainSimulationMath',g); assert.equal(gate(v,'simulation-nav').status,'unknown'); assert.match(v.verdict,/无法完整|不足/);
});
test('explicitly complete empty ledger supports genuine zero trading and zero holdings', () => {
 const v=run('explainSimulationMath',{ledgerComplete:true,ledger:[],finalPositions:[],metrics:{initialCapital:1000,finalNav:1000,totalFees:0,slippageCost:0,totalCosts:0,valuationComplete:true},curve:[{nav:1000,cash:1000,holdingsValue:0}]});
 for(const id of ['simulation-nav','simulation-cash','simulation-fees','simulation-positions']) assert.equal(gate(v,id).status,'pass');
 assert.match(v.equations.find(x=>x.formula.includes('PnL_net')).substitution,/1000.*1000.*= 0/);
});

test('explicitly incomplete nonempty ledger cannot pass complete cash fee or position audits', () => {
 const g=structuredClone(simulation); g.ledgerComplete=false;
 const v=run('explainSimulationMath',g);
 for(const id of ['simulation-cash','simulation-fees','simulation-positions']) {
  assert.equal(gate(v,id).status,'unknown');
  assert.match(gate(v,id).source,/ledgerComplete/);
 }
 assert.match(v.verdict,/账本.*不完整/);
});
test('partial observed costs cannot prove fees fail to explain all losses', () => {
 const g=structuredClone(simulation); g.ledgerComplete=false;
 const v=run('explainSimulationMath',g);
 assert.ok(!v.equations.some(x=>x.formula.includes('PnL_same_path_addback')));
 assert.doesNotMatch(v.equations.map(x=>x.meaning).join(' '),/费用不足以解释全部损失/);
 assert.match(gate(v,'simulation-fees').substitution,/10/);
 assert.match(gate(v,'simulation-fees').reason,/小计|不完整/);
});
