// Read-only HTTP/DOM-structure and saved-data verification for the workflow cleanup.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {terminal} from '../platform/quant-factor-platform/tests/paper-terminal-harness.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)),base='http://127.0.0.1:5555';
const read=async path=>{const r=await fetch(base+path);assert.equal(r.status,200,path);return r;};
const page=await(await read('/')).text(),paper=await(await read('/paper/')).text();
assert.doesNotMatch(page,/data-tdx-history="sync"|data-tdx-history="reload"/);
assert.match(page,/<details class="source-detail">/);assert.match(page,/data-source-control="overview"/);
assert.equal((paper.match(/data-source-control="cache"/g)||[]).length,1);
assert.match(paper,/id="modeObserve"/);assert.match(paper,/id="modeReplay"/);
for(const [,asset] of paper.matchAll(/(?:src|href)="(assets\/[^"]+)"/g))await read('/paper/'+asset);
await read('/assets/source-refresh.js');
const results=[];
for(const source of ['tdx-history','tdx','network','history']) {
  const data=await(await read('/market-data-api/source-data?source='+source)).json(),t=terminal();assert.equal(t.load(data),true);t.flush();t.balanced();
  assert.equal(t.nodes.get('executionDock').hidden,true);assert.equal(t.nodes.get('accountSummary').hidden,true);assert.equal(t.nodes.get('flowSection').hidden,true);assert.equal(t.nodes.get('tapeSection').hidden,true);
  const hasBook=data.symbols[0].depth.asks.length||data.symbols[0].depth.bids.length;
  assert.equal(t.nodes.get('bookPanel').hidden,!hasBook);assert.equal(t.stored.size,0);
  t.run("paperUX.intent='replay';renderReplayControls();");assert.equal(t.nodes.get('replayWorkflow').hidden,false);assert.equal(t.nodes.get('executionDock').hidden,true);
  results.push({source,coverage:data.meta.available+'/'+data.meta.requested,supportedPeriods:JSON.parse(t.run('JSON.stringify(availableTimeframes(market.get(state.code)))')),observationOrderPanelHidden:true});
}
const baseline=JSON.parse(readFileSync(join(root,'outputs/live-market-data/ui-workflow/before.json'),'utf8'));
for(const [path,hash] of Object.entries(baseline))assert.equal(createHash('sha256').update(readFileSync(join(root,path))).digest('hex'),hash,path);
const status=await(await read('/market-data-api/intraday/status?light=1')).json();assert.equal(status.automatic_enabled,false);
const report={ok:true,checkedAt:new Date().toISOString(),results,protectedFiles:Object.keys(baseline).length,automaticEnabled:status.automatic_enabled,newAcquisitionRequests:0,accountWrites:0,visualAcceptance:false,
  visualBlocker:'Computer Use stopped because it could not verify whether the current browser URL is allowed. No browser input continued.'};
writeFileSync(join(root,'outputs/live-market-data/ui-workflow/selfcheck.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
