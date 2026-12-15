import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSourceCatalog } from '../source-catalog.mjs';
import { effectiveConfig } from '../stock-library.mjs';

function fixture(run) {
  const root = mkdtempSync(join(tmpdir(), 'source-catalog-'));
  const config = join(root, 'platform/quant-factor-platform/config'); mkdirSync(config, { recursive: true });
  const stock = (code, name, active = true) => ({ code, name, daily: active, quote: active, minute: active, audit: false, priority: 1 });
  const library = { schema: 'stock-library.v1', version: 3, id: 'library', stocks: [stock('000001', '平安银行'), stock('600519', '贵州茅台'), stock('600036', '招商银行'), stock('600000', '浦发银行', false)] };
  const saved = { schema: 'source-catalog.v1', revision: 1, original_codes: ['000001', '600519', '600036'], tdx_codes: ['000001', '600519', '600036'] };
  const lp = join(config, 'stock-library.json'), sp = join(config, 'source-catalog.json');
  writeFileSync(lp, JSON.stringify(library)); writeFileSync(sp, JSON.stringify(saved));
  try { return run({ root, library, saved, lp, sp, controller: createSourceCatalog({ projectRoot: root, now: () => new Date('2026-12-01T09:00:00Z') }) }); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

test('TDX is an independent unconnected three-stock category and the original pool is unchanged', () => fixture(({ controller, library, lp }) => {
  const before = readFileSync(lp, 'utf8'), config = effectiveConfig({}, library, 'intraday');
  const status = controller.status(), tdx = status.categories.find(c => c.id === 'tdx');
  assert.equal(tdx.state, 'not_connected'); assert.equal(tdx.enabled, false); assert.equal(tdx.codes.length, 3);
  assert.equal(tdx.quote_target_seconds, 3); assert.equal(status.stocks.length, 4);
  assert.deepEqual(status.stocks.find(s => s.code === '000001').source_categories, ['original', 'tdx']);
  assert.deepEqual(status.stocks.find(s => s.code === '600000').source_categories, []);
  assert.equal(readFileSync(lp, 'utf8'), before); assert.deepEqual(effectiveConfig({}, library, 'intraday'), config);
}));

test('saving source selection archives revisions and never changes stock flags, versions or original membership', () => fixture(({ controller, lp, root }) => {
  const before = readFileSync(lp, 'utf8');
  const result = controller.save({ codes: ['600000'], expected_revision: 1, expected_library_version: 3, enabled: true });
  assert.equal(result.changed, true); assert.equal(result.catalog.revision, 2); assert.deepEqual(result.catalog.tdx_codes, ['600000']);
  assert.equal(result.catalog.categories[1].enabled, false); assert.equal(readFileSync(lp, 'utf8'), before);
  assert.equal(result.catalog.original_codes.length, 3);
  assert.ok(existsSync(join(root, 'outputs/live-market-data/source-catalog-history/1.json')));
  assert.ok(existsSync(join(root, 'outputs/live-market-data/source-catalog-history/2.json')));
}));

test('empty, oversized, duplicate, non-string and unknown source selections are rejected without writes', () => fixture(({ controller, sp }) => {
  const before = readFileSync(sp, 'utf8');
  for (const codes of [[], ['000001','600519','600036','600000'], ['000001','000001'], [600000], ['999999'], ['../../secret']]) {
    assert.throws(() => controller.save({ codes, expected_revision: 1, expected_library_version: 3 }));
    assert.equal(readFileSync(sp, 'utf8'), before);
  }
}));

test('concurrent stock-library or source edits reject stale source saves', () => fixture(({ controller }) => {
  assert.throws(() => controller.save({ codes: ['600000'], expected_revision: 0, expected_library_version: 3 }), /重新加载/);
  assert.throws(() => controller.save({ codes: ['600000'], expected_revision: 1, expected_library_version: 2 }), /重新加载/);
  assert.equal(controller.save({ codes: ['000001','600519','600036'], expected_revision: 1, expected_library_version: 3 }).changed, false);
}));

test('a removed library member is visible as unresolved and is never claimed connected or requested', () => fixture(({ controller, library, lp }) => {
  library.version++; library.stocks = library.stocks.filter(s => s.code !== '600036'); writeFileSync(lp, JSON.stringify(library));
  const status = controller.status();
  assert.deepEqual(status.unresolved_codes, ['600036']); assert.equal(status.categories[1].configured, false);
  assert.equal(status.categories[1].codes.includes('600036'), false); assert.equal(status.categories[1].enabled, false);
}));

test('invalid or absent source configuration fails explicitly instead of creating fake ready status', () => fixture(({ controller, sp }) => {
  writeFileSync(sp, '{broken'); assert.throws(() => controller.status());
  rmSync(sp); assert.throws(() => controller.status(), /配置缺失/);
}));

test('expanded library labels Beijing correctly and cannot route unsupported boards into TDX',()=>fixture(({controller,library,lp,sp})=>{
  library.stocks.push({code:'920001',name:'北京样本',daily:false,quote:false,minute:false,audit:false,priority:1});writeFileSync(lp,JSON.stringify(library));
  const row=controller.status().stocks.find(s=>s.code==='920001');assert.equal(row.market,'bj');assert.equal(row.collection_supported,false);
  const before=readFileSync(sp,'utf8');assert.throws(()=>controller.save({codes:['920001'],expected_revision:1,expected_library_version:3}),/仅支持沪深普通股票/);
  assert.equal(readFileSync(sp,'utf8'),before);
}));

test('both finance providers appear as manual sources without joining quote subscriptions',()=>fixture(({controller})=>{
  const finance=controller.status().categories.filter(c=>c.state==='manual_finance');
  assert.deepEqual(finance.flatMap(c=>c.providers),['stock_financial_report_sina','stock_financial_analysis_indicator_em']);
  assert.ok(finance.every(c=>c.codes.length===0));
}));
