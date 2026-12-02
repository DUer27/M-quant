import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {initializePaperHistoryBundle} from '../platform/quant-factor-platform/paper-history-bootstrap.mjs';

const args=process.argv.slice(2);let dataRoot=null,checkOnly=false;
for(let i=0;i<args.length;i++){if(args[i]==='--check')checkOnly=true;else if(args[i]==='--data-root'&&args[i+1]&&!args[i+1].startsWith('--'))dataRoot=args[++i];else throw Error('用法：node tools/bootstrap_paper_history.mjs [--check] [--data-root 数据目录]');}
const projectRoot=dataRoot?resolve(dataRoot):fileURLToPath(new URL('../',import.meta.url));
const report=initializePaperHistoryBundle({projectRoot,checkOnly});
console.log(JSON.stringify(report,null,2));
if(!['initialized','already_present','present'].includes(report.state)||report.missing)process.exitCode=1;
