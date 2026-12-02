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
  const data = { revision: 1, library_version: 3, original_codes: ['000001', '600519', '600036'], tdx_codes: ['000001', '600519', '600036'], unresolved_codes: [],
    stocks: [['000001','平安银行'],['600519','贵州茅台'],['600036','招商银行'],['600000','浦发银行']].map(([code,name]) => ({ code, name, market: code.startsWith('6') ? 'sh' : 'sz', source_categories: code === '600000' ? [] : ['original','tdx'] })),
    categories: [{id:'web',name:'现有网络行情',codes:['000001'],providers:['sina.quote'],note:'原通道'}, {id:'tdx',name:'通达信 · pytdx直连',codes:['000001','600519','600036'],providers:['tdx.quote','tdx.minute'],note:'尚未接入'}], note:'来源名单独立管理' };
  globalThis.document = { hidden: false, createElement: element, querySelector: selector => selector === '#source-catalog-panel' ? panel : { click() { libraryClicks++; } } };
  globalThis.setInterval = callback => { poll = callback; return 0; };
  globalThis.fetch = async (url, options) => {
    const body = options ? JSON.parse(options.body) : null; calls.push({ url, body });
    if (body && failSave) return { ok: false, json: async () => ({ error: '名单已更新，请重新加载' }) };
    if (url === '/market-data-api/tdx/probe') {
      data.tdx_collection={state:'running',active:true,can_start:false};
      return {ok:true,json:async()=>({accepted:true,reason:'已开始取数'})};
    }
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

test('manual probe uses only the saved versions and does not change source selection', async () => fixture(async ({ fields, calls }) => {
  await fields.get('probe').handlers.click();
  const probe = calls.find(call=>call.url==='/market-data-api/tdx/probe');
  assert.deepEqual(probe.body,{expected_revision:1,expected_library_version:3});
  assert.equal(fields.get('probe').disabled,true);assert.match(fields.get('tdx-state').textContent,/取数中/);
  assert.equal(calls.some(call=>call.body?.codes),false);
}));

test('dirty selection cannot trigger collection before it is saved', async () => fixture(async ({ fields, calls }) => {
  const box=fields.get('rows').children[2].children[0].children[0];box.checked=false;box.handlers.change();
  assert.equal(fields.get('probe').disabled,true);await fields.get('probe').handlers.click();
  assert.equal(calls.some(call=>call.url==='/market-data-api/tdx/probe'),false);
}));
