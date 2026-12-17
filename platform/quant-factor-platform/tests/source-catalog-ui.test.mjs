import test from 'node:test';
import assert from 'node:assert/strict';
import { mountSourceCatalog } from '../assets/source-catalog.js';

const turn = () => new Promise(resolve => setImmediate(resolve));
async function fixture(run, visible = true) {
  const fields = new Map(), calls = [], old = { document: globalThis.document, fetch: globalThis.fetch, setInterval: globalThis.setInterval };
  const element = () => ({ value: '', textContent: '', children: [], handlers: {}, attrs: {},
    append(...nodes) { this.children.push(...nodes); }, replaceChildren() { this.children = []; },
    setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(k, f) { this.handlers[k] = f; } });
  const panel = { querySelector(selector) { const name = selector.match(/"([^"]+)"/)[1]; if (!fields.has(name)) fields.set(name, element()); return fields.get(name); } };
  let libraryClicks = 0, poll, failSave = false;
  const data = { source_check: { active: false, report: null }, revision: 1, library_version: 3, original_codes: ['000001', '600519', '600036'], tdx_codes: ['000001', '600519', '600036'], unresolved_codes: [],
    stocks: [['000001','平安银行'],['600519','贵州茅台'],['600036','招商银行'],['600000','浦发银行']].map(([code,name]) => ({ code, name, market: code.startsWith('6') ? 'sh' : 'sz', source_categories: code === '600000' ? [] : ['original','tdx'] })),
    categories: [{id:'web',name:'现有网络行情',codes:['000001'],providers:['sina.quote'],note:'原通道'}, {id:'tdx',name:'通达信 · pytdx直连',codes:['000001','600519','600036'],providers:['tdx.quote','tdx.minute'],note:'尚未接入'}], note:'来源名单独立管理' };
  globalThis.document = { hidden: false, createElement: element, querySelector: selector => selector === '#source-catalog-panel' ? panel : { click() { if(selector==='[data-collection-section="config/stocks"]')libraryClicks++; } } };
  globalThis.setInterval = callback => { poll = callback; return 0; };
  globalThis.fetch = async (url, options) => {
    const body = options?.body ? JSON.parse(options.body) : null; calls.push({ url, body });
    if (url.endsWith('/source-check')) {
      assert.equal(options.method, 'POST');
      if (failSave) return { ok: false };
      data.source_check = { active: false, report: { started_at: '2026-12-17T16:11:00+08:00',
        finished_at: '2026-12-17T16:11:12+08:00', daily_date: '2026-12-16', daily_cutoff: '16:30',
        daily_code: '000001', minute_code: '000001', quote_count: 3, providers: {
          eastmoney: { daily: { state: 'available', count: 10 }, quote: {state:'cooldown',code:'600036',blocked_until:1800000000}, minute: { state: 'network' } },
          tencent: { daily: { state:'lagging' }, quote: { state: 'close', matched: 3, total: 3 } },
          sina: { minute: { state: 'sample', count: 238 } }
        } } };
      return { ok: true, json: async () => structuredClone(data.source_check) };
    }
    if (body && failSave) return { ok: false, json: async () => ({ error: '名单已更新，请重新加载' }) };
    if (body) { data.revision++; data.tdx_codes = body.codes; data.categories[1].codes = body.codes; }
    return { ok: true, json: async () => body ? { changed: true, catalog: structuredClone(data) } : structuredClone(data) };
  };
  try { const controller = mountSourceCatalog({ isVisible: () => visible }); await turn(); await run({ fields, calls, controller, poll, libraryClicks: () => libraryClicks, fail: () => { failSave = true; } }); }
  finally { Object.assign(globalThis, old); }
}

test('source page distinguishes configured TDX selection from a working connection', async () => fixture(async ({ fields, calls, libraryClicks }) => {
  assert.match(fields.get('summary').textContent, /库存4只/); assert.match(fields.get('selected').textContent, /3\/3只/);
  assert.match(fields.get('categories').children[1].children[1].textContent, /尚未接入/);
  assert.equal(calls.length, 1); assert.equal(fields.get('save').disabled, true);
  fields.get('library').handlers.click(); assert.equal(libraryClicks(), 1);
}));

test('source selection enforces three stocks and saves revisions without enabling collection', async () => fixture(async ({ fields, calls }) => {
  const box = i => fields.get('rows').children[i].children[0].children[0];
  box(3).checked = true; box(3).handlers.change(); assert.equal(box(3).checked, false);
  box(2).checked = false; box(2).handlers.change(); box(3).checked = true; box(3).handlers.change();
  await fields.get('save').handlers.click(); const body = calls.at(-1).body;
  assert.deepEqual(body.codes, ['000001','600519','600000']); assert.equal(body.expected_revision, 1); assert.equal(body.expected_library_version, 3);
  assert.equal('enabled' in body, false); assert.match(fields.get('message').textContent, /尚未开始通达信取数/);
}));

test('dirty selection survives polling, search and save conflicts', async () => fixture(async ({ fields, calls, poll, fail }) => {
  const box = fields.get('rows').children[2].children[0].children[0]; box.checked = false; box.handlers.change();
  const count = calls.length; poll(); await turn(); assert.equal(calls.length, count);
  fields.get('search').value = '600000'; fields.get('search').handlers.input(); assert.equal(fields.get('rows').children.length, 1);
  fail(); await fields.get('save').handlers.click(); assert.match(fields.get('message').textContent, /重新加载/);
  assert.match(fields.get('selected').textContent, /2\/3只.*未保存/); assert.equal(fields.get('save').disabled, false);
}));

test('hidden sources page does not fetch or trigger collector calls', async () => fixture(async ({ calls, poll }) => {
  poll(); await turn(); assert.equal(calls.length, 0);
}, false));

test('manual TDX command requires the saved selection and honors source availability', async () => fixture(async ({ fields, calls, controller }) => {
  assert.equal(controller.probeBlocker(),'');
  const box=fields.get('rows').children[2].children[0].children[0];box.checked=false;box.handlers.change();
  assert.match(controller.probeBlocker(),/未保存/);
  assert.equal(calls.some(call=>call.body),false);
  await fields.get('save').handlers.click();
  assert.equal(controller.probeBlocker(),'');
}));

test('checking public sources keeps the TDX draft and distinguishes unsupported, delayed and failed samples', async () => fixture(async ({ fields, calls, poll, fail }) => {
  poll(); await turn();
  assert.ok(calls.every(call => call.url.endsWith('source-catalog')));
  const box = fields.get('rows').children[1].children[0].children[0];
  box.checked = false; box.handlers.change();
  assert.equal(fields.get('check-rows').children[0].children[2].children[1].textContent, '模拟盘备用');
  const button = fields.get('check');
  await Promise.all([button.handlers.click(), button.handlers.click()]);
  assert.equal(calls.filter(c => c.url.endsWith('/source-check')).length, 1);
  assert.match(fields.get('selected').textContent, /2\/3只.*未保存/);
  assert.equal(box.checked, false);
  const cell = (i, j) => fields.get('check-rows').children[i].children[j].children;
  assert.equal(cell(0, 1)[0].textContent, '可用');
  assert.equal(cell(0, 2)[0].textContent, '冷却中');
  assert.match(cell(0, 2)[1].textContent, /模拟盘备用.*抽查代码 600036.*可重试/);
  assert.equal(cell(1, 3)[0].textContent, '未接入');
  assert.equal(cell(0, 3)[0].textContent, '连接失败');
  assert.equal(cell(1, 1)[0].textContent, '未到目标日');
  assert.equal(cell(1, 2)[0].textContent, '收盘快照');
  assert.match(cell(1, 2)[1].textContent, /3\/3/);
  assert.match(cell(2, 3)[1].textContent, /238/);
  fail(); await button.handlers.click();
  assert.match(fields.get('check-status').textContent, /未能完成/);
  assert.match(fields.get('check-status').textContent, /上次检查/);
  assert.equal(button.disabled, false);
}));
