import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {initializePaperHistoryBundle} from '../platform/quant-factor-platform/paper-history-bootstrap.mjs';
import {initializePaperAshare2026Bundle} from '../platform/quant-factor-platform/paper-a-share-bootstrap.mjs';
import {initializeUnifiedHistoryBundle} from '../platform/quant-factor-platform/paper-unified-bootstrap.mjs';
import {initializeDailyDataBundle} from '../platform/quant-factor-platform/daily-data-bundle.mjs';

const args=process.argv.slice(2);let dataRoot=null,checkOnly=false;
for(let i=0;i<args.length;i++){if(args[i]==='--check')checkOnly=true;else if(args[i]==='--data-root'&&args[i+1]&&!args[i+1].startsWith('--'))dataRoot=args[++i];else throw Error('用法：node tools/bootstrap_paper_history.mjs [--check] [--data-root 数据目录]');}
const projectRoot=dataRoot?resolve(dataRoot):fileURLToPath(new URL('../',import.meta.url));
const report={paper_history:initializePaperHistoryBundle({projectRoot,checkOnly}),paper_a_share_2026:initializePaperAshare2026Bundle({projectRoot,checkOnly}),paper_unified_history:initializeUnifiedHistoryBundle({projectRoot,checkOnly})};
console.log(JSON.stringify(report,null,2));
const daily=initializeDailyDataBundle({projectRoot,checkOnly});if(daily.state!=='not_provided'){console.log(JSON.stringify({daily_data:daily},null,2));if(!['initialized','already_present','present'].includes(daily.state))process.exitCode=1;}
for(const item of Object.values(report))if(!['initialized','already_present','present'].includes(item.state)||item.missing)process.exitCode=1;
