import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {captureDailyBundle,initializeDailyDataBundle} from '../platform/quant-factor-platform/daily-data-bundle.mjs';
let projectRoot=fileURLToPath(new URL('../',import.meta.url)),bundleDirectory,install=false,checkOnly=false;
const args=process.argv.slice(2);
for(let i=0;i<args.length;i++){if(args[i]==='--root'&&args[i+1])projectRoot=resolve(args[++i]);else if(args[i]==='--destination'&&args[i+1])bundleDirectory=resolve(args[++i]);else if(args[i]==='--install')install=true;else if(args[i]==='--check'){install=true;checkOnly=true;}else throw Error('用法：node tools/package_daily_history.mjs [--root 项目目录] [--destination 日K增量包目录] [--install|--check]');}
try{const result=(install?initializeDailyDataBundle:captureDailyBundle)({projectRoot,bundleDirectory,checkOnly,onProgress:progress=>process.stderr.write(JSON.stringify(progress)+'\n')});console.log(JSON.stringify(result));if(['failed','collection_active'].includes(result.state))process.exitCode=1;}catch(error){console.error(error.message);process.exitCode=1;}
