// Read-only target planning for a paperExecutionView. The desk rechecks all orders at commit.
import {paperDay, paperHash} from './paper-execution.mjs';
import {replayFee} from './paper-replay.mjs';
import {SNAPSHOT_POLICY, snapshotPhase} from './paper-snapshot.mjs';

const identity = /^[A-Za-z0-9._:-]{1,96}$/;
const virtualCode = /^SIM\d{3}$/;
const stockCode = /^(00|30|60)\d{4}$/;
const positive = n => Number.isFinite(n) && n > 0;
const cents = n => Math.round(n * 100);
const minute = 60_000;
const model = {
  name:'本地分钟逻辑回归', version:'paper-minute-logit.v1',
  minBars:20, maxBars:60, threshold:50,
  features:['常数', '1分钟涨幅', '3分钟涨幅', '相对前3分钟均量'],
};

// Only explicit virtual exercises use these bars. No external stock fallback.
export function demoMinuteHistory(codes, now) {
  const end = Math.floor(+new Date(now) / minute) * minute;
  if (!Number.isFinite(end) || !codes.every(code => virtualCode.test(code))) throw Error('只允许为 SIM 虚拟标的生成演练样本');
  // Alternate the synthetic regime after each virtual day so T+1 exits can be exercised.
  const dayIndex = (Date.parse(paperDay(end)) - Date.parse('2026-12-02')) / 86_400_000;
  return Object.fromEntries(codes.map(code => {
    const index = Number(code.slice(3)), base = index * 1000;
    const direction = (index + dayIndex) % 2 ? 1 : -1;
    // Repeating rising/falling segments train both classes; the last segment alternates by code.
    const price = i => (base + direction * (Math.abs(i % 10 - 5) - 5) * (1 + index % 3)) / 100;
    return [code, Array.from({length:40}, (_, i) => {
      const o = price(i), c = price(i + 1);
      return {t:new Date(end - (40 - i) * minute).toISOString(), o, h:Math.max(o,c), l:Math.min(o,c), c,
        v:100 + (i % 3) * 10, synthetic:true};
    })];
  }));
}

function scoreMinutes(history, clock, virtual) {
  if (!Array.isArray(history)) return {problem:'等待已完成的分钟行情'};
  const rows = [];
  for (const bar of history) {
    const stamp = bar?.t;
    if (typeof stamp !== 'string') return {problem:'分钟时间无效'};
    const time = Date.parse(/^\d{4}-\d{2}-\d{2} \d\d:\d\d$/.test(stamp)
      ? stamp.replace(' ', 'T') + ':00+08:00' : stamp);
    if (!Number.isFinite(time) || time % minute) return {problem:'分钟时间无效'};
    // The feed may label by minute start. Wait an entire minute, even for end-labelled data.
    if (time + minute > clock) continue;
    if (!virtual && bar.synthetic) return {problem:'外部行情账户不使用演练样本'};
    if (!virtual && bar.closureVerified !== true) return {problem:'分钟闭合未经核验，等待有效样本'};
    if (![bar.o,bar.h,bar.l,bar.c].every(positive) || bar.h < Math.max(bar.o,bar.c) ||
        bar.l > Math.min(bar.o,bar.c) || !positive(bar.v)) return {problem:'分钟量价无效'};
    if (rows.length && rows.at(-1).time >= time) return {problem:'分钟数据重复或倒序'};
    rows.push({time, c:bar.c, v:bar.v});
  }
  const bars = rows.slice(-model.maxBars);
  if (bars.length < model.minBars) return {problem:'分钟样本不足，已完成 ' + bars.length + '/' + model.minBars + ' 根'};
  if (clock - bars.at(-1).time > 2 * minute || paperDay(bars.at(-1).time) !== paperDay(clock)) {
    return {problem:'等待最新的已完成分钟行情'};
  }
  // Avoid features or training labels that span lunch, a missing minute or a change of day.
  function features(i) {
    if (bars[i].time - bars[i-3].time !== 3 * minute) return null;
    const scale = x => Math.max(-3, Math.min(3, x));
    const avg = (bars[i-1].v + bars[i-2].v + bars[i-3].v) / 3;
    return [1, scale(1000 * (bars[i].c / bars[i-1].c - 1)),
      scale(1000 * (bars[i].c / bars[i-3].c - 1)), avg > 0 ? scale(bars[i].v / avg - 1) : 0];
  }
  const samples = [];
  for (let i = 3; i < bars.length - 1; i++) {
    const x = features(i);
    if (x && bars[i+1].time - bars[i].time === minute) samples.push({x, y:Number(bars[i+1].c > bars[i].c)});
  }
  const input = features(bars.length - 1);
  if (!input || samples.length < model.minBars - 4) return {problem:'连续分钟训练样本不足'};
  if (samples.every(s => s.y === samples[0].y)) return {problem:'训练样本只有单一涨跌类别'};
  const weights = [0,0,0,0];
  const predict = x => 1 / (1 + Math.exp(-weights.reduce((sum, w, i) => sum + w * x[i], 0)));
  for (let iteration = 0; iteration < 60; iteration++) {
    const gradient = weights.map(() => 0);
    for (const {x,y} of samples) {
      const residual = y - predict(x);
      for (let j = 0; j < x.length; j++) gradient[j] += residual * x[j];
    }
    for (let j = 0; j < weights.length; j++) {
      weights[j] += .15 * (gradient[j] / samples.length - (j ? .02 * weights[j] : 0));
    }
  }
  const score = Number((predict(input) * 100).toFixed(2));
  return {score, evidence:{through:new Date(bars.at(-1).time).toISOString(), samples:samples.length,
    trainingHash:paperHash(bars), weights, input}};
}

function gate(account, signal, clock) {
  if (!account?.available || !account.integrity?.ok || account.brokerExecutionAllowed !== false) return '模拟账户不可用或账本核对失败';
  if (account.halted) return '账户风控已暂停';
  if (!signal || signal.schema_version !== 'signal.v1' ||
      ![signal.strategy_id, signal.signal_id].every(id => typeof id === 'string' && identity.test(id)) ||
      typeof signal.strategy_version !== 'string' || !signal.strategy_version.trim()) return '策略身份、信号或版本缺失';
  const profile = account.accountSetup;
  if (signal.action === 'RECORD_ONLY' || profile?.action === 'RECORD_ONLY') return '仅记录信号，不生成买卖候选';
  if (signal.action !== 'TARGET_PORTFOLIO' || !['ready_local_paper_watch','ready_controlled_paper_watch'].includes(signal.gate_status)) {
    return '策略尚未通过模拟交易准入';
  }
  if (profile && (profile.strategyId !== signal.strategy_id || profile.strategyVersion !== signal.strategy_version)) return '策略身份或版本与账户不符';
  const effective = Date.parse(signal.effective_at), expires = Date.parse(signal.expires_at);
  if (!(effective <= clock && clock < expires) || paperDay(clock) !== signal.signal_date ||
      paperDay(effective) !== signal.signal_date || account.day !== signal.signal_date) return '信号未生效、已过期或交易日不匹配';
  const virtual = account.source === 'virtual';
  if (!virtual && !['platform','market-screen'].includes(profile?.sourceKind)) return '仅允许已绑定的平台策略或市场筛选结果参与自动扫描';
  if (profile && (!Array.isArray(profile.targets) || !Array.isArray(profile.originalTargets) ||
      profile.targets.some(row => !profile.originalTargets.some(original => original.symbol === row.symbol)))) {
    return '账户股票池含原策略外标的，不能自动接管';
  }
  if (virtual ? account.sourceBinding !== 'virtual.generator.v1'
      : account.source !== 'external' || account.executionPolicy !== SNAPSHOT_POLICY ||
        !/^external\.public-snapshot\.(sina|tencent)\.v1$/.test(account.sourceBinding)) return '未绑定受支持的纸面行情模型';
  if (!virtual && (snapshotPhase(clock,[account.day]) !== 'continuous' || account.lastSnapshot?.phase !== 'continuous')) return '等待连续交易时段的有效行情';
  const seen = new Set();
  if (!Array.isArray(signal.portfolio) || !signal.portfolio.length || signal.portfolio.length > 50) return '策略组合为空或无效，保留持仓';
  const cashWeight = signal.cash_target_weight ?? 0;
  let weight = Number(cashWeight);
  if (!['number','string'].includes(typeof cashWeight) || !String(cashWeight).trim() ||
      !Number.isFinite(weight) || weight < 0 || weight > 1) return '策略现金比例无效';
  for (const row of signal.portfolio) {
    if (!row || typeof row.symbol !== 'string' || seen.has(row.symbol) || row.asset_type && row.asset_type !== 'stock' ||
        !(stockCode.test(row.symbol) || virtual && virtualCode.test(row.symbol))) return '策略股票重复或资产未适配';
    if (profile && !profile.originalTargets.some(item => item.symbol === row.symbol)) return '策略股票池已变化，请重新绑定';
    seen.add(row.symbol);
    const w = Number(row.target_weight);
    if (!['number','string'].includes(typeof row.target_weight) || !String(row.target_weight).trim() ||
        !Number.isFinite(w) || w < 0 || w > 1 || (row.target_quantity != null && (!Number.isSafeInteger(row.target_quantity) ||
        row.target_quantity < 0 || row.target_quantity % 100 !== 0))) return '目标权重或股数无效';
    weight += w;
  }
  if (weight > 1 + 1e-9) return '目标组合与现金权重超过 100%';
  if ((virtual || profile?.dynamic === true) && !signal.portfolio.some(row => (row.target_quantity ?? Number(row.target_weight)) > 0)) {
    return '目标组合缺少有效股票，保留持仓';
  }
  if (profile?.dynamic === true) {
    const {generated_at, ...stable} = signal;
    if (profile.signalId !== signal.signal_id || profile.signalDate !== signal.signal_date ||
        profile.signalIdentityHash !== paperHash(stable) || profile.targets.length !== seen.size ||
        !profile.targets.every(row => seen.has(row.symbol))) return '动态股票池与目标信号不一致，等待同步';
  }
  return null;
}

function quoteIssue(account, quote, clock) {
  if (!quote) return '标的不在账户股票池';
  if (quote.problem) return quote.problem;
  const age = clock - Date.parse(quote.sourceTime);
  if (!Number.isFinite(age) || age < -account.risk.futureToleranceMs || age > account.risk.maxQuoteAgeMs ||
      paperDay(quote.sourceTime) !== account.day) return '行情过期或时钟异常';
  if (account.source === 'external' && (!account.lastSnapshot?.acceptedCodes?.includes(quote.code) ||
      /ST|退|^[NC*]/i.test(quote.name))) return '本轮行情未通过校验或股票未适配';
  if (quote.phase !== 'continuous' || quote.status !== 'trading' || !Number.isSafeInteger(quote.sequence) ||
      ![quote.last,quote.bid,quote.ask,quote.lowerLimit,quote.upperLimit].every(positive) || quote.sequence < 0 ||
      quote.bid > quote.ask || quote.ask > quote.upperLimit || quote.bid < quote.lowerLimit ||
      quote.last < quote.lowerLimit || quote.last > quote.upperLimit) return '行情阶段、序号或价格边界无效';
  return null;
}

// A target reduction is not a cash credit or a free position slot until the desk fills it.
function addExits({account, held, pending, targets, quotes, excludedCodes, assess, result}) {
  for (const position of held) {
    const {code,qty:heldQty,sellable} = position;
    const quote = quotes.get(code);
    const target = targets.get(code);
    const skip = reason => result.skipped.push({code,side:'sell',reason});
    if (pending.some(order => order.code === code) || position.reservedShares > 0) {
      skip('已有未完成委托，等待成交或撤单');
      continue;
    }
    if (excludedCodes[code]) {skip(excludedCodes[code]); continue;}
    const assessment = assess(code);
    if (assessment.problem) {skip(assessment.problem); continue;}
    const weak = result.mode === 'ai' && assessment.score <= model.threshold;
    const targetQuantity = weak || !target ? 0 : target.targetQuantity;
    if (targetQuantity >= heldQty) {skip('已持仓，未触发减仓条件'); continue;}
    if (!Number.isSafeInteger(sellable) || sellable <= 0 || sellable > heldQty) {
      skip('T+1 限制或可卖股数不足');
      continue;
    }
    if (!Number.isSafeInteger(quote.availableVolume) || quote.availableVolume < Math.min(sellable,100)) {
      skip('当前可成交量不足，等待有效行情');
      continue;
    }
    const available = Math.min(heldQty - targetQuantity, sellable, 10_000_000);
    // Odd lots can only be disposed of by selling the entire available balance.
    const qty = available === sellable ? available : Math.floor(available / 100) * 100;
    if (qty <= 0) {skip('可减仓数量不足一手'); continue;}
    if (account.orders.length + result.candidates.length >= account.risk.maxOrders) {
      skip('已达账户委托数上限');
      continue;
    }
    const cap = Math.max(cents(quote.lowerLimit), Math.floor(cents(quote.bid) * (1 - account.risk.marketProtection)));
    const reason = !target ? '已移出目标股票池' : weak
      ? '本地模型 ' + assessment.score + ' 分，未超过 ' + model.threshold + ' 分'
      : '目标仓位降至 ' + targetQuantity + ' 股';
    result.candidates.push({code,side:'sell',symbol:target?.symbol ?? code,rank:target?.rank ?? null,
      name:quote.name,price:quote.last,targetQuantity,heldQty,sellable,qty,cap:cap/100,reserve:0,
      sourceTime:quote.sourceTime,sequence:quote.sequence,quoteSequence:quote.sequence,...assessment,
      reason:reason + '，可卖 ' + sellable + ' 股' + (qty < heldQty - targetQuantity ? '，本轮部分减仓' : '')});
  }
}

export function scanPaperCandidates({account, signal, mode='strategy', history={}, now=new Date(), maxPositions=5, budgetPct=10, excludedCodes={}}) {
  if (!['strategy','ai'].includes(mode) || !Number.isInteger(maxPositions) || maxPositions < 1 || maxPositions > 50 ||
      !positive(budgetPct) || budgetPct > 100) throw Error('扫描模式、持仓数量或单笔预算无效');
  const virtual = account?.source === 'virtual';
  const clock = +new Date(virtual ? account.clock : now);
  const result = {
    mode, candidates:[], skipped:[], blocked:null, brokerExecutionAllowed:false,
    signalId:signal?.signal_id, strategyId:signal?.strategy_id, strategyVersion:signal?.strategy_version,
    signalDate:signal?.signal_date, effectiveAt:signal?.effective_at, expiresAt:signal?.expires_at, gateStatus:signal?.gate_status,
    sourceHash:signal ? paperHash(signal) : null, sourceBinding:account?.sourceBinding, accountId:account?.id,
    model:{...(mode === 'ai' ? structuredClone(model) : {name:'策略目标排序', version:'paper-rank.v1'}),
      executionVersion:virtual || account?.accountSetup?.dynamic === true ? 'paper-target-adjust.v2' : 'paper-entry.v1'},
  };
  const block = reason => {
    result.blocked = reason;
    if (Array.isArray(signal?.portfolio)) result.skipped = signal.portfolio.slice(0,50).map(row => ({code:row?.symbol, reason}));
    return result;
  };
  const issue = gate(account, signal, clock);
  if (issue) return block(issue);
  const {risk,accountSetup:profile} = account;
  const quotes = new Map(account.quotes.map(q => [q.code,q]));
  const held = account.positions.filter(p => p.qty > 0);
  if (held.some(p => quoteIssue(account, quotes.get(p.code), clock))) return block('已有持仓估值不完整，等待有效行情');
  const pending = account.orders.filter(o => ['待成交','部分成交'].includes(o.status));
  const occupied = new Set([...held, ...pending].map(p => p.code));
  const canExit = virtual || profile?.dynamic === true;
  const targets = new Map();
  const assess = code => mode === 'ai'
    ? scoreMinutes(history?.[code], Math.min(clock, Date.parse(quotes.get(code).sourceTime)), virtual)
    : {score:null};
  const ranked = [];
  for (const [index,row] of signal.portfolio.entries()) {
    const symbol = row.symbol;
    const code = profile?.mapping?.find(item => item.symbol === symbol)?.code ?? symbol;
    const quote = quotes.get(code);
    const skip = reason => result.skipped.push({code,reason});
    const configured = profile?.targets?.find(item => item.symbol === symbol);
    if (profile && !configured) {skip('不在当前账户选定的股票池'); continue;}
    const problem = quoteIssue(account,quote,clock);
    if (problem) {
      // One incomplete external batch must not silently become a different target portfolio.
      if (!virtual) return block(code + '：' + problem);
      skip(problem);
      continue;
    }
    const original = profile?.originalTargets?.find(item => item.symbol === symbol);
    const weight = (configured && Math.abs(configured.target_weight - original.target_weight) > 1e-9
      ? configured.target_weight : Number(row.target_weight)) * (profile?.allocationScale ?? 1);
    const explicit = configured?.target_quantity !== original?.target_quantity ? configured?.target_quantity : row.target_quantity;
    const targetQuantity = explicit ?? Math.floor(account.total * weight / quote.last / 100) * 100;
    const rank = Number.isSafeInteger(row.rank) && row.rank > 0 ? row.rank : index + 1;
    if (!Number.isSafeInteger(targetQuantity) || targetQuantity < 0 || targets.has(code)) return block('策略目标数量或映射无效');
    targets.set(code,{symbol,rank,targetQuantity});
    if (canExit && held.some(p => p.code === code)) continue;
    if (occupied.has(code)) {skip('已持仓或有未完成委托'); continue;}
    if (excludedCodes[code]) {skip(excludedCodes[code]); continue;}
    if (targetQuantity < 100) {skip('目标不足一手'); continue;}
    const assessment = assess(code);
    if (assessment.problem) {skip(assessment.problem); continue;}
    if (mode === 'ai' && assessment.score <= model.threshold) {
      result.skipped.push({code,...assessment,reason:'模型评分未超过 ' + model.threshold + ' 分'});
      continue;
    }
    ranked.push({code,side:'buy',symbol,rank,name:quote.name,price:quote.last,targetQuantity,...assessment,
      sourceTime:quote.sourceTime,sequence:quote.sequence,quoteSequence:quote.sequence,
      reason:mode === 'ai' ? '本地模型 ' + assessment.score + ' 分，训练样本 ' + assessment.evidence.samples + ' 组' : '策略排名第 ' + rank + ' 位'});
  }
  if (canExit && held.length) {
    if (targets.size !== signal.portfolio.length) return block('目标组合不完整，保留持仓');
    addExits({account,held,pending,targets,quotes,excludedCodes,assess,result});
  }
  ranked.sort((a,b) => b.score - a.score || a.rank - b.rank || a.code.localeCompare(b.code));

  // Model the desk's IOC reserve in integer cents, including fees and previously pending orders.
  const equity = cents(account.total);
  let cash = cents(account.availableCash);
  let exposure = cents(account.mv) + pending.filter(o => o.side === 'buy')
    .reduce((sum,o) => sum + cents(o.cap) * (o.qty - o.filled), 0);
  for (const row of ranked) {
    const {code} = row;
    const skip = reason => result.skipped.push({...row,reason});
    if (occupied.size >= maxPositions) {skip('持仓与待买委托已占满名额'); continue;}
    if (account.orders.length + result.candidates.length >= risk.maxOrders) {skip('已达账户委托数上限'); continue;}
    const quote = quotes.get(code);
    const cap = Math.min(cents(quote.upperLimit), Math.ceil(cents(quote.ask) * (1 + risk.marketProtection)));
    const budget = Math.min(cash, Math.floor(equity * risk.orderBudget), Math.floor(equity * budgetPct / 100));
    const grossRoom = Math.floor(equity * risk.grossExposure) - exposure;
    const maxQty = Math.min(row.targetQuantity, 10_000_000, Math.floor(grossRoom / cap), Math.floor(equity * risk.symbolExposure / cap));
    let qty = Math.floor(Math.min(maxQty, budget / cap) / 100) * 100;
    const reserve = n => cap * n + replayFee('buy', cap * n).total;
    while (qty > 0 && reserve(qty) > budget) qty -= 100;
    if (!(qty >= 100)) {skip('可用资金、仓位或含费预算不足一手'); continue;}
    const cost = reserve(qty);
    const sizing = {equity:equity/100, availableCash:cash/100, budget:budget/100, budgetPct,
      deskBudget:Math.floor(equity*risk.orderBudget)/100, grossRoom:grossRoom/100,
      symbolLimit:Math.floor(equity*risk.symbolExposure)/100, targetQuantity:row.targetQuantity,
      referenceLast:quote.last, referenceAsk:quote.ask, upperLimit:quote.upperLimit,
      cap:cap/100, lotSize:100, quantity:qty, reserve:cost/100, fees:replayFee('buy',cap*qty).total/100,
      nextLotReserve:reserve(qty+100)/100, maxQty};
    cash -= cost;
    exposure += qty * cap;
    occupied.add(code);
    result.candidates.push({...row,qty,cap:cap/100,reserve:cost/100,sizing});
  }
  return result;
}
