/* =========================================================
   6. 账户与交易（隔离账本 ISOLATED LEDGER）
   ---------------------------------------------------------
   · 账户 / 委托 / 成交只存在这个独立对象与浏览器本地存储里；
   · 绝不写回行情数据包，也不修改任何行情对象（下单不产生市场冲击）；
   · 从存储读入的数据必须经白名单与数值校验，外部数据无法污染页面。
   ========================================================= */
const STORE_KEY = 'mquant.simutrade.ledger.observation.v1';
const EXECUTION_ALLOWED = false;
const ORDER_STATUS = ['待成交', '部分成交', '已成交', '已撤单', '废单'];
const acc = { schema: 2, init: 0, cash: 0, positions: {}, orders: [], trades: [], flows: [] };

function numOr(v, fb) {
  const n = Number(v);
  return isFinite(n) ? n : fb;
}

function saveAcc() {
  const payload = {
    schema: 2,
    init: acc.init,
    cash: acc.cash,
    positions: {},
    orders: acc.orders.slice(0, 120),
    trades: acc.trades.slice(0, 200),
    flows: acc.flows.slice(0, 200),
    updatedAt: new Date().toISOString()
  };
  Object.keys(acc.positions).forEach(k => {
    const p = acc.positions[k];
    payload.positions[k] = { qty: p.qty, cost: p.cost };
  });
  try { localStorage.setItem(STORE_KEY, JSON.stringify(payload)); } catch (e) { /* 存储不可用时仅保留内存态 */ }
}

function loadAcc() {
  acc.init = numOr(ENGINE.initialCash, DEFAULT_ENGINE.initialCash);
  acc.cash = acc.init;
  acc.positions = {};
  acc.orders = [];
  acc.trades = [];
  acc.flows = [];

  let o = null;
  try { o = JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); } catch (e) { o = null; }
  if (!o || o.schema !== 2) return;

  acc.init = Math.max(1, numOr(o.init, acc.init));
  acc.cash = Math.max(0, numOr(o.cash, acc.init));

  if (o.positions && typeof o.positions === 'object') {
    Object.keys(o.positions).forEach(code => {
      const p = o.positions[code];
      if (!market.has(code) || !p) return;
      const qty = Math.floor(numOr(p.qty, 0));
      if (qty <= 0) return;
      acc.positions[code] = {
        code: code,
        name: market.get(code).name,
        qty: qty,
        cost: Math.max(0, numOr(p.cost, 0))
      };
    });
  }

  if (Array.isArray(o.orders)) {
    acc.orders = o.orders.filter(x => x && market.has(x.code)).slice(0, 120).map(x => ({
      id: String(x.id || ''),
      time: String(x.time || ''),
      code: String(x.code),
      name: market.get(x.code).name,
      side: x.side === 'sell' ? 'sell' : 'buy',
      price: Math.max(0, numOr(x.price, 0)),
      qty: Math.max(0, Math.floor(numOr(x.qty, 0))),
      filled: Math.max(0, Math.floor(numOr(x.filled, 0))),
      status: ORDER_STATUS.indexOf(x.status) >= 0 ? x.status : '废单',
      type: x.type === 'market' ? 'market' : 'limit'
    }));
  }

  if (Array.isArray(o.trades)) {
    acc.trades = o.trades.filter(x => x && market.has(x.code)).slice(0, 200).map(x => ({
      id: String(x.id || ''),
      time: String(x.time || ''),
      code: String(x.code),
      name: market.get(x.code).name,
      side: x.side === 'sell' ? 'sell' : 'buy',
      price: Math.max(0, numOr(x.price, 0)),
      qty: Math.max(0, Math.floor(numOr(x.qty, 0))),
      amount: Math.max(0, numOr(x.amount, 0)),
      fee: Math.max(0, numOr(x.fee, 0))
    }));
  }

  if (Array.isArray(o.flows)) {
    acc.flows = o.flows.slice(0, 200).filter(x => x).map(x => ({
      time: String(x.time || ''),
      type: String(x.type || ''),
      amount: numOr(x.amount, 0),
      balance: Math.max(0, numOr(x.balance, 0)),
      note: String(x.note || '')
    }));
  }
}

/* 输入层：所有输入先做格式与范围校验，通过后才进入账本 */
function readNumber(el, opt) {
  const raw = String(el && el.value != null ? el.value : '').trim();
  if (!/^-?\d+(\.\d{1,6})?$/.test(raw)) return NaN;
  const n = Number(raw);
  if (!isFinite(n)) return NaN;
  if (opt && opt.min != null && n < opt.min) return NaN;
  if (opt && opt.max != null && n > opt.max) return NaN;
  return n;
}

function calcFee(side, amount) {
  const comm = Math.max(amount * ENGINE.commission, ENGINE.minCommission);
  const transfer = amount * ENGINE.transferFee;
  const stamp = side === 'sell' ? amount * ENGINE.stampTax : 0;
  return +(comm + transfer + stamp).toFixed(2);
}

function calcAccount() {
  let mv = 0, floatPnl = 0, dayPnl = 0;
  Object.keys(acc.positions).forEach(code => {
    const p = acc.positions[code];
    const s = market.get(code);
    if (!s) return;
    mv += s.last * p.qty;
    floatPnl += (s.last - p.cost) * p.qty;
    dayPnl += (s.last - s.prevClose) * p.qty;
  });
  const total = acc.cash + mv;
  return { mv, floatPnl, dayPnl, total, pnl: total - acc.init, pct: (total / acc.init - 1) * 100 };
}

let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 1900);
}

function submitOrder() {
  if(typeof replayUI !== 'undefined' && replayUI.active)return submitReplayOrder();
  if (!EXECUTION_ALLOWED) { toast('行情观察不成交；请在左侧新建或恢复历史模拟回放'); return false; }
  const s = market.get(state.code);
  if (!s) return;
  if (s.isIndex) { toast('指数行情不可直接交易，请在左侧自选股选择个股'); return; }

  const lot = Number(ENGINE.lotSize) || 100;
  let price = readNumber($('#inpPrice'), { min: 0.001, max: 1000000 });
  const qty = readNumber($('#inpQty'), { min: lot, max: 100000000 });
  if (state.mkt) price = s.last;
  if (!isFinite(price) || price <= 0) { toast('请输入有效的委托价格'); return; }
  if (!isFinite(qty) || !Number.isInteger(qty) || qty % lot !== 0) { toast('委托数量需为 ' + lot + ' 股的整数倍'); return; }

  const limit = s.prevClose * (/^(300|688)/.test(s.code) ? 1.2 : 1.1);
  const floor = s.prevClose * (/^(300|688)/.test(s.code) ? 0.8 : 0.9);
  if (price > limit || price < floor) {
    toast('委托价超出涨跌停区间 ' + fmt(floor, s.dp) + ' ~ ' + fmt(limit, s.dp));
    return;
  }

  if (state.side === 'buy') {
    const need = price * qty + calcFee('buy', price * qty);
    if (need > acc.cash + 0.001) { toast('可用资金不足，需 ' + fmt(need, 2) + ' 元'); return; }
  } else {
    const pos = acc.positions[s.code];
    if (!pos || pos.qty < qty) { toast('可卖数量不足'); return; }
  }

  const order = {
    id: 'O' + Date.now() + Math.floor(Math.random() * 900 + 100),
    time: nowStr(),
    code: s.code,
    name: s.name,
    side: state.side,
    price: state.mkt ? s.last : price,
    qty: qty,
    filled: 0,
    status: '待成交',
    type: state.mkt ? 'market' : 'limit'
  };
  acc.orders.unshift(order);
  if (acc.orders.length > 120) acc.orders.pop();
  state.mkt = false;
  $$('#priceChips button').forEach(b => b.classList.remove('on'));
  matchOrders();
  renderAll();
  toast((order.type === 'market' ? '市价' : '限价') + (order.side === 'buy' ? '买入' : '卖出') + '委托已提交');
}

function matchOrders() {
  if (!EXECUTION_ALLOWED) { return false; }
  const time = nowStr();
  acc.orders.forEach(o => {
    if (o.status !== '待成交') return;
    const s = market.get(o.code);
    if (!s) return;
    let fill = false, px = o.price;
    if (o.side === 'buy' && s.last <= o.price) { fill = true; px = Math.min(o.price, s.last); }
    if (o.side === 'sell' && s.last >= o.price) { fill = true; px = Math.max(o.price, s.last); }
    if (!fill) return;
    executeFill(o, px, o.qty - o.filled, time);
  });
}

function executeFill(o, price, qty, time) {
  if (!EXECUTION_ALLOWED) { return false; }
  const s = market.get(o.code);
  if (!s) return;
  const amount = +(price * qty).toFixed(2);
  const fee = calcFee(o.side, amount);

  if (o.side === 'buy') {
    if (acc.cash + 0.001 < amount + fee) { o.status = '废单'; return; }
    acc.cash = +(acc.cash - amount - fee).toFixed(2);
    const pos = acc.positions[o.code] || { code: o.code, name: o.name, qty: 0, cost: 0 };
    pos.cost = +(((pos.cost * pos.qty) + amount + fee) / (pos.qty + qty)).toFixed(4);
    pos.qty += qty;
    acc.positions[o.code] = pos;
  } else {
    const pos = acc.positions[o.code];
    if (!pos || pos.qty < qty) { o.status = '废单'; return; }
    acc.cash = +(acc.cash + amount - fee).toFixed(2);
    pos.qty -= qty;
    if (pos.qty === 0) delete acc.positions[o.code];
  }

  o.filled += qty;
  o.status = o.filled >= o.qty ? '已成交' : '部分成交';
  o.fillPrice = price;
  o.fillTime = time;

  acc.trades.unshift({ id: o.id, time, code: o.code, name: o.name, side: o.side, price, qty, amount, fee });
  if (acc.trades.length > 200) acc.trades.pop();
  acc.flows.unshift({
    time,
    type: o.side === 'buy' ? '买入' : '卖出',
    amount: o.side === 'buy' ? -(amount + fee) : (amount - fee),
    balance: acc.cash,
    note: o.name + ' ' + qty + '股 @' + fmt(price, s.dp)
  });
  if (acc.flows.length > 200) acc.flows.pop();
  saveAcc();
}

function cancelOrder(id) {
  if(typeof replayUI !== 'undefined' && replayUI.active)return replayAction({action:'cancel',order_id:id});
  const o = acc.orders.find(x => x.id === id);
  if (!o || o.status !== '待成交') return;
  o.status = '已撤单';
  saveAcc();
  renderRecords();
  toast('委托已撤销');
}

function quickSell(code) {
  const pos = acc.positions[code];
  if (!pos) return;
  setSymbol(code);
  setSide('sell');
  $('#inpQty').value = pos.qty;
  $('#inpPrice').value = market.get(code).last.toFixed(market.get(code).dp);
  updateEstimate();
  toast('已填入卖出委托，确认后提交');
}

function flatAll() {
  if (!EXECUTION_ALLOWED) { toast('观察模式暂不开放平仓'); return false; }
  const codes = Object.keys(acc.positions);
  if (!codes.length) { toast('当前无持仓'); return; }
  codes.forEach(code => {
    const s = market.get(code);
    const p = acc.positions[code];
    if (!s || !p) return;
    const order = {
      id: 'O' + Date.now() + Math.floor(Math.random() * 900 + 100),
      time: nowStr(), code, name: p.name, side: 'sell',
      price: s.last, qty: p.qty, filled: 0, status: '待成交', type: 'market'
    };
    acc.orders.unshift(order);
    executeFill(order, s.last, p.qty, nowStr());
  });
  saveAcc();
  renderAll();
  toast('已按最新价一键平仓');
}
