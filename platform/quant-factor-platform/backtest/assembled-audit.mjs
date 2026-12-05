import { compileAssembledStrategy } from './assembled-contract.mjs';

const fen = value => Math.round(value * 100 + 1e-7);
const fail = message => { throw Object.assign(Error('独立回测核对失败：' + message), { code: 'ASSEMBLED_AUDIT_FAILED', status: 409 }); };
const check = (condition, message) => { if (!condition) fail(message); };

// 独立重算排序、现金、持仓、费用和净值；不调用账户引擎的feeFor/accountSteps。
export function auditAssembledReport(report, snapshot) {
  const compiled = compileAssembledStrategy(report.strategyProduct), config = report.config;
  check(report.status === 'succeeded' && report.provenance.executionConfigHash === compiled.configHash, '报告来源与执行配置不符');
  for (const signal of report.signals) {
    const rows = snapshot.factors[signal.date]?.rows; check(Array.isArray(rows), '信号缺少对应的冻结因子截面');
    const sourceById = new Map(compiled.factors.map(factor => [factor.factorId, factor.sourceFactor]));
    const candidates = rows.filter(row => compiled.execution.filters.every(rule => rule.operator === 'gte' ? row.values[sourceById.get(rule.factorId)] >= rule.value : row.values[sourceById.get(rule.factorId)] <= rule.value));
    const ranked = candidates.map(row => ({ code: row.code, score: compiled.factors.reduce((sum, factor) => {
      const lower = candidates.filter(other => other.values[factor.sourceFactor] < row.values[factor.sourceFactor]).length;
      const equal = candidates.filter(other => other.values[factor.sourceFactor] === row.values[factor.sourceFactor]).length;
      const rank = (lower + (equal + 1) / 2) / candidates.length;
      return sum + factor.weight * (factor.direction === 'higher_is_better' ? rank : 1 - rank);
    }, 0) })).sort((a, b) => b.score - a.score || a.code.localeCompare(b.code));
    check(JSON.stringify(signal.selectedCodes) === JSON.stringify(ranked.slice(0, config.portfolio.selectionCount).map(row => row.code)), '入选股票与独立因子排序不符');
    check(signal.scores.length === ranked.length && ranked.every((row, i) => row.code === signal.scores[i].code && Math.abs(row.score - signal.scores[i].score) < 1e-12), '逐股得分或排序不符');
    check(signal.adapter?.configHash === compiled.configHash, '信号未使用本次执行配置');
  }
  const positions = new Map(), orders = new Map(report.orders.map(order => [order.id, order])), signals = new Map(report.signals.map(signal => [signal.id, signal]));
  const bars = new Map(Object.entries(snapshot.stocks).map(([code, stock]) => [code, new Map(stock.bars.map(row => [row.date, row]))]));
  const fillsByDay = new Map(), actionsByDay = new Map();
  for (const fill of report.fills) { if (!fillsByDay.has(fill.date)) fillsByDay.set(fill.date, []); fillsByDay.get(fill.date).push(fill); }
  for (const action of report.corporateActionLedger) { if (!actionsByDay.has(action.date)) actionsByDay.set(action.date, []); actionsByDay.get(action.date).push(action); }
  const initial = fen(config.account.initialCash); let cash = initial, receivable = 0;
  const fees = { commission: 0, stampDuty: 0, transferFee: 0, slippageImpact: 0 };
  for (const day of report.daily) {
    for (const action of actionsByDay.get(day.date) || []) {
      cash += fen(action.cashDelta || 0); receivable += fen(action.incomeDelta || 0) - fen(action.cashDelta || 0);
      if (action.phase === 'ex' && action.bonusQuantity) {
        if (!positions.has(action.code)) positions.set(action.code, []);
        positions.get(action.code).push({ quantity: action.bonusQuantity, date: day.date, availableDate: action.listingDate });
      }
    }
    for (const fill of fillsByDay.get(day.date) || []) {
      const order = orders.get(fill.orderId), signal = signals.get(fill.signalId);
      check(order && signal && order.signalId === fill.signalId && fill.signalDate === signal.date && fill.date > signal.date, '成交订单、信号或先后时序不符');
      check(fill.side === order.side && fill.code === order.code && Number.isInteger(fill.quantity) && fill.quantity > 0, '成交证券、方向或数量无效');
      const bar = bars.get(fill.code)?.get(fill.date); check(bar && bar.tradestatus === '1', '成交日缺少可交易行情');
      const open = fen(Number(bar.open)), price = Math.round(open * (1 + (fill.side === 'buy' ? 1 : -1) * config.costs.slippageBps / 10000));
      check(price === fen(fill.price) && open === fen(fill.open), '成交价与原价开盘及滑点不符');
      const gross = price * fill.quantity, commission = Math.max(fen(config.costs.minimumCommission), Math.round(gross * config.costs.commissionRate));
      const stampDuty = fill.side === 'sell' ? Math.round(gross * report.feeRules.stampDutySellRate) : 0, transferFee = Math.round(gross * report.feeRules.transferRate);
      const charge = commission + stampDuty + transferFee;
      check(gross === fen(fill.gross) && commission === fen(fill.commission) && stampDuty === fen(fill.stampDuty) && transferFee === fen(fill.transferFee) && charge === fen(fill.accountingFees), '逐笔成交金额或费用不符');
      if (!positions.has(fill.code)) positions.set(fill.code, []);
      const lots = positions.get(fill.code);
      if (fill.side === 'buy') lots.push({ date: fill.date, quantity: fill.quantity });
      else {
        let remaining = fill.quantity;
        for (const lot of lots) if (lot.date < fill.date && (!lot.availableDate || lot.availableDate <= fill.date)) { const used = Math.min(remaining, lot.quantity); remaining -= used; lot.quantity -= used; }
        check(remaining === 0, '卖出数量超过T+1可卖持仓');
      }
      const delta = fill.side === 'buy' ? -gross - charge : gross - charge;
      check(delta === fen(fill.cashDelta), '成交现金变动不符'); cash += delta;
      check(cash >= 0 && cash === fen(fill.cashAfter), '成交后现金不符或为负');
      for (const [field, value] of Object.entries({ commission, stampDuty, transferFee, slippageImpact: Math.abs(price - open) * fill.quantity })) fees[field] += value;
    }
    const expected = [...positions].map(([code, lots]) => ({ code, quantity: lots.reduce((sum, lot) => sum + lot.quantity, 0) })).filter(row => row.quantity > 0).sort((a, b) => a.code.localeCompare(b.code));
    const held = day.holdings.map(row => ({ code: row.code, quantity: row.quantity })).sort((a, b) => a.code.localeCompare(b.code));
    check(JSON.stringify(expected) === JSON.stringify(held) && held.length <= config.portfolio.maxHoldings, '日终持仓或最大持仓数不符');
    const market = expected.reduce((sum, row) => { const close = bars.get(row.code)?.get(day.date)?.close; check(close > 0, '日终估值价格缺失'); return sum + row.quantity * fen(Number(close)); }, 0);
    check(cash === fen(day.cash) && market === fen(day.marketValue) && receivable === fen(day.dividendsReceivable), '日终现金、市值或应收红利不符');
    const equity = cash + market + receivable;
    check(equity === fen(day.equity) && Math.abs(equity / initial - day.nav) < 1e-12, '资产或净值不符');
  }
  for (const [field, value] of Object.entries(fees)) check(value === fen(report.fees[field]), '累计' + field + '不符');
  check(fees.commission + fees.stampDuty + fees.transferFee === fen(report.fees.accountingFees), '现金费用汇总不符');
  check(report.daily.at(-1).equity === report.finalAccount.equity, '期末账户与最后净值不符');
  return { passed: true, signalRanksRecomputed: true, feesRecomputed: true, cashRecomputed: true, positionsAndTPlusOneRecomputed: true, equityAndNavRecomputed: true, tradingDays: report.daily.length, signals: report.signals.length, fills: report.fills.length };
}
