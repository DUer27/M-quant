import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { bindInvestorResearchNavigation } from '../assets/investor-research-navigation.js';

test('opening mathematical tools rechecks overflow without changing global navigation', () => {
  let toggle, measurements = 0;
  const tools = { open: false, addEventListener: (name, fn) => { assert.equal(name, 'toggle'); toggle = fn; } };
  const document = { querySelector: selector => {
    assert.equal(selector, '#investor-advanced-tools'); return tools;
  } };
  bindInvestorResearchNavigation({ document, window: {}, schedule: fn => fn(), syncCollapsibleData: () => measurements++ });
  toggle(); assert.equal(measurements, 0);
  tools.open = true; toggle(); assert.equal(measurements, 1);
});

test('only mathematical tools are collapsed and existing factor retest remains visible', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const tools = html.slice(html.indexOf('<details id="investor-advanced-tools"'), html.indexOf('</details>', html.indexOf('<details id="investor-advanced-tools"')));
  assert.ok(tools.includes('id="return-mapping-config"'));
  assert.ok(tools.includes('id="return-mapping-attribution"'));
  assert.ok(!tools.includes('id="backtest-factor-table"'));
  assert.ok(!tools.includes('id="download-joinquant-csv"'));
  assert.ok(!html.includes('class="irl-nav-entry"'));
});
