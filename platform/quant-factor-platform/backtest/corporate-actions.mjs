import {createHash} from 'node:crypto';

export const CORPORATE_ACTION_VERSION = '1.0.0';
export const CORPORATE_ACTION_DEFAULTS = Object.freeze({
  taxModel: 'fixed_rate_assumption', cashTaxRate: 0,
  fractionalSharePolicy: 'block', unknownActionPolicy: 'block',
});
export const CORPORATE_ACTION_TAX_NOTICE = '现金红利采用显式固定税率模拟；默认0%为税前口径，不代表自然人差别化红利税已结清，未实现按持有期补税。';

const fail = (message, code = 'CORPORATE_ACTION_REQUIRED') => {
  throw Object.assign(Error(message), {code, status: 409});
};
const validDate = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)
  && Number.isFinite(Date.parse(d)) && new Date(d + 'T00:00:00Z').toISOString().slice(0, 10) === d;
const money = n => Math.round(n * 100 + 1e-7);
const yuan = n => n / 100;
const quantityOf = p => p.lots.reduce((sum, lot) => sum + lot.quantity, 0);
const amount = (value, field) => {
  if (value === '' || value === null || value === undefined) return 0;
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(String(value)) || !Number.isFinite(Number(value)) || Number(value) < 0)
    fail('公司行动数值无效：' + field);
  return Number(value);
};

/** 只规范化来源事件，不以复权因子的比值猜测分红金额。 */
export function prepareCorporateActions(stocks, calendar, start, end) {
  const schedule = {}, actions = [], unsupported = [], seen = new Map();
  let duplicatesRemoved = 0;
  const put = (date, phase, action) => {
    if (date >= start && date <= end) (schedule[date] ??= []).push({phase, action});
  };
  const tradingOnOrAfter = day => calendar.find(d => d >= day) || day;
  for (const [code, stock] of Object.entries(stocks)) {
    const relevant = new Map();
    for (const row of stock.dividends || []) {
      const exDate = row.dividOperateDate;
      if (!validDate(exDate) || exDate < start || row.dividRegistDate > end) continue;
      const normalized = {
        code, security: stock.security || code, recordDate: row.dividRegistDate, exDate,
        payDate: row.dividPayDate || null, listingDate: row.dividStockMarketDate || null,
        cashPerShare: amount(row.dividCashPsBeforeTax, '税前每股红利'),
        bonusRatio: amount(row.dividStocksPs, '每股送股') + amount(row.dividReserveToStockPs, '每股转增'),
      };
      const identity = code + ':' + exDate;
      const canonical = JSON.stringify(normalized);
      if (seen.has(identity)) {
        if (seen.get(identity) !== canonical) fail(code + ' ' + exDate + '公司行动记录冲突，禁止任意选取或重复入账', 'CORPORATE_ACTION_CONFLICT');
        duplicatesRemoved++;
        continue;
      }
      seen.set(identity, canonical);
      const action = {...normalized, id: createHash('sha256').update(canonical).digest('hex')};
      let reason = null;
      if (row.code !== action.security) reason = '公司行动证券身份不符';
      else if (!validDate(action.recordDate) || action.recordDate >= exDate || !calendar.includes(action.recordDate)) reason = '股权登记日缺失、未被交易日历覆盖或顺序错误';
      else if (!calendar.includes(exDate)) reason = '除权日不在已覆盖交易日历内';
      else if (!action.cashPerShare && !action.bonusRatio) reason = '事件没有明确的现金或送转权益，不能由复权因子猜测';
      else if (action.cashPerShare && (!validDate(action.payDate) || action.payDate < exDate)) reason = '现金红利派息日缺失或早于除权日';
      else if (action.bonusRatio && (!validDate(action.listingDate) || action.listingDate < exDate)) reason = '送转股份上市日缺失或早于除权日';
      else if (/配股|缩股|拆股|合并|拆细/.test(row.dividCashStock || '')) reason = '包含尚未实现的配股、拆并股或其他权益安排';
      if (reason) action.unsupportedReason = reason;
      relevant.set(exDate, action);
    }
    for (const row of stock.adjustments || []) {
      const day = row.dividOperateDate;
      if (day < start || day > end || relevant.has(day)) continue;
      relevant.set(day, {id: code + ':' + day + ':unresolved', code, exDate: day,
        unsupportedReason: '存在来源除权因子事件，但缺少可核对的完整分红送转明细'});
    }
    for (const action of relevant.values()) {
      actions.push(action);
      if (action.unsupportedReason) {
        unsupported.push({code, date: action.exDate, reason: action.unsupportedReason});
        put(action.exDate, 'unsupported', action);
        continue;
      }
      put(action.recordDate, 'record', action);
      put(action.exDate, 'ex', action);
      if (action.cashPerShare) put(tradingOnOrAfter(action.payDate), 'pay', action);
      if (action.bonusRatio) put(tradingOnOrAfter(action.listingDate), 'listing', action);
    }
  }
  return {schedule, actions, audit: {version: CORPORATE_ACTION_VERSION, actions: actions.length,
    duplicatesRemoved, unsupported, taxNotice: CORPORATE_ACTION_TAX_NOTICE}};
}

/** 单账户权益账本：登记日冻结资格，除权日确认应收，到账后才成为可用现金。 */
export class CorporateActionLedger {
  constructor({schedule = {}, positions, settings = CORPORATE_ACTION_DEFAULTS, log, cancelOrders = () => {}}) {
    this.schedule = schedule;
    this.positions = positions;
    this.settings = {...CORPORATE_ACTION_DEFAULTS, ...settings};
    if (this.settings.taxModel !== 'fixed_rate_assumption' || !Number.isFinite(this.settings.cashTaxRate)
      || this.settings.cashTaxRate < 0 || this.settings.cashTaxRate > 1
      || this.settings.fractionalSharePolicy !== 'block' || this.settings.unknownActionPolicy !== 'block')
      fail('公司行动规则配置无效');
    this.log = log;
    this.cancelOrders = cancelOrders;
    this.entitlements = new Map();
    this.processed = new Set();
    this.entries = [];
    this.gross = 0;
    this.tax = 0;
    this.income = 0;
    this.paid = 0;
  }
  entry(day, action, phase, message, extra = {}) {
    const row = {date: day, actionId: action.id, code: action.code, phase, message,
      cashDelta: 0, incomeDelta: 0, ...extra};
    this.entries.push(row);
    this.log(day, 'corporate_action', message, row);
  }
  capture(day) {
    for (const {phase, action} of this.schedule[day] || []) {
      if (phase !== 'record' || this.entitlements.has(action.id)) continue;
      const p = this.positions[action.code];
      if (!p) fail('公司行动涉及账户之外的证券：' + action.code);
      const held = quantityOf(p);
      this.entitlements.set(action.id, {quantity: held, cycle: p.cycle,
        lots: p.lots.map(lot => ({lot, quantity: lot.quantity})), net: 0});
      this.entry(day, action, 'record', `${action.code}登记日收盘确认${held}股的分红送转资格`, {eligibleQuantity: held});
    }
  }
  process(day) {
    for (const phase of ['unsupported', 'ex', 'pay', 'listing']) {
      for (const item of this.schedule[day] || []) {
        if (item.phase !== phase) continue;
        const action = item.action, key = action.id + ':' + phase;
        if (this.processed.has(key)) continue;
        this.processed.add(key);
        const p = this.positions[action.code];
        if (!p) fail('公司行动涉及账户之外的证券：' + action.code);
        if (phase === 'unsupported') {
          if (quantityOf(p)) fail(`${day} ${action.code}实际持仓跨越未支持的公司行动：${action.unsupportedReason}`);
          this.entry(day, action, phase, `${action.code}存在未支持事件，本账户无持仓，无权益入账`);
          continue;
        }
        const entitlement = this.entitlements.get(action.id);
        // 本引擎从空仓开始；登记日在回测前的事件不能给区间内买入的股票发红利。
        if (!entitlement || !entitlement.quantity) {
          if (phase === 'ex') this.entry(day, action, phase, `${action.code}本账户无登记日资格，不发放分红送转`);
          continue;
        }
        if (phase === 'ex') {
          const rawBonus = entitlement.quantity * action.bonusRatio, bonus = Math.round(rawBonus);
          if (Math.abs(rawBonus - bonus) > 1e-7) fail(`${day} ${action.code}产生零碎送转股，缺少登记结算分配明细，停止而不擅自取整`, 'FRACTIONAL_SHARE_REQUIRED');
          const gross = money(entitlement.quantity * action.cashPerShare);
          const tax = Math.round(gross * this.settings.cashTaxRate), net = gross - tax;
          if (bonus) {
            let bonusCost = 0;
            for (const frozen of entitlement.lots) {
              if (frozen.lot.quantity !== frozen.quantity) fail('登记日至除权日前原持仓已变化，送转成本分配尚未覆盖');
              const originalCost = frozen.lot.cost;
              frozen.lot.cost = Math.round(originalCost / (1 + action.bonusRatio));
              bonusCost += originalCost - frozen.lot.cost;
            }
            p.lots.push({date: action.recordDate, availableDate: action.listingDate,
              quantity: bonus, cost: bonusCost, origin: 'corporate_action', actionId: action.id});
            this.cancelOrders(action.code, day);
          }
          entitlement.net = net;
          this.gross += gross; this.tax += tax; this.income += net;
          entitlement.cycle.income = (entitlement.cycle.income || 0) + net;
          this.entry(day, action, phase, `${action.code}确认税前红利${yuan(gross)}元、模拟红利税${yuan(tax)}元及送转${bonus}股`,
            {eligibleQuantity: entitlement.quantity, grossDividend: yuan(gross), dividendTax: yuan(tax),
              incomeDelta: yuan(net), bonusQuantity: bonus, listingDate: action.listingDate,
              receivableAfter: yuan(this.income - this.paid)});
        } else if (phase === 'pay') {
          this.paid += entitlement.net;
          this.entry(day, action, phase, `${action.code}红利到账${yuan(entitlement.net)}元，转为可用现金`,
            {cashDelta: yuan(entitlement.net), sourcePayDate: action.payDate, receivableAfter: yuan(this.income - this.paid)});
        } else {
          this.entry(day, action, phase, `${action.code}送转股份到达来源上市日，解除对应锁定`, {listingDate: action.listingDate});
        }
      }
    }
  }
  get receivable() { return this.income - this.paid; }
  summary() {
    return {grossDividends: yuan(this.gross), dividendTax: yuan(this.tax), netDividendIncome: yuan(this.income),
      dividendsPaid: yuan(this.paid), dividendsReceivable: yuan(this.receivable),
      settings: this.settings, taxNotice: CORPORATE_ACTION_TAX_NOTICE};
  }
}
