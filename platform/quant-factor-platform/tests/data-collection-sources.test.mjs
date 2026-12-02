import test from 'node:test';
import assert from 'node:assert/strict';
import { mountDataCollectionCenter } from '../assets/data-collection.js';

test('sources and stock library are separate panes and hide intraday collection content', () => {
  const old = { document: globalThis.document, window: globalThis.window };
  const nodes = ['sources','stocks','monitor','charts','quality','daily'].map(name => ({ dataset: { collectionTarget: name }, attrs: {}, handlers: {},
    classList: { toggle() {} }, setAttribute(k,v) { this.attrs[k]=v; }, addEventListener(k,f) { this.handlers[k]=f; } }));
  const panes = nodes.map(node => ({ dataset: { collectionPane: node.dataset.collectionTarget }, hidden: true }));
  const intradayPanel = { hidden: false };
  const root = { classList: { contains: () => true }, querySelectorAll: selector => selector.includes('target') ? nodes : panes,
    querySelector: () => intradayPanel };
  let intradayOptions, calls=0;
  globalThis.document = { hidden: false, querySelector: selector => selector === '#data-collection-view' ? root : null, addEventListener() {} };
  globalThis.window = { addEventListener() {} };
  try {
    const control = mountDataCollectionCenter({ mountDaily: () => ({}), mountIntraday: options => { intradayOptions=options;return { refresh() { calls++; } }; } });
    const initial=calls;
    control.select('sources');
    assert.equal(intradayPanel.hidden,true);assert.equal(intradayOptions.isVisible(),false);assert.equal(calls,initial);
    assert.equal(panes.find(p=>p.dataset.collectionPane==='sources').hidden,false);
    assert.equal(nodes[0].attrs['aria-selected'],'true');
    control.select('stocks');assert.equal(intradayPanel.hidden,true);assert.equal(panes[0].hidden,true);
    control.select('charts');assert.equal(intradayPanel.hidden,false);assert.equal(intradayOptions.isChartVisible(),true);
  } finally { Object.assign(globalThis,old); }
});
