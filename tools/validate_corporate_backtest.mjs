import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {readCoreSnapshot} from '../platform/quant-factor-platform/backtest/core-data.mjs';
import {runCoreBacktest} from '../platform/quant-factor-platform/backtest/core-engine.mjs';

const root=resolve(import.meta.dirname,'..'),{snapshot,manifest}=readCoreSnapshot(root);
const before=readFileSync(join(root,'outputs/core-backtest/latest-snapshot.json'),'utf8');
const report=await runCoreBacktest(snapshot,{}, {runId:'corporate-action-validation-20261130',snapshotId:manifest.snapshotId});
const directory=join(root,'outputs/audits/corporate-actions-20261130');mkdirSync(directory,{recursive:true});
writeFileSync(join(directory,'result.json'),JSON.stringify(report,null,2));
const summary={status:report.status,actualRange:report.actualRange,observations:report.observations,
  finalAccount:report.finalAccount,corporateActions:report.corporateActions,normalization:report.dataAudit.corporateActions,
  fills:report.fills.length,signals:report.signals.length,checks:report.checks,
  recognizedEvents:report.corporateActionLedger.filter(e=>e.phase==='ex'&&e.eligibleQuantity),
  sourceManifestUnchanged:before===readFileSync(join(root,'outputs/core-backtest/latest-snapshot.json'),'utf8')};
writeFileSync(join(directory,'validation.json'),JSON.stringify(summary,null,2));
console.log(JSON.stringify(summary,null,2));
