// Explicit one-off cache completion. Does not expand scheduled collection pools.
import {readFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createIndependentDaily} from '../platform/quant-factor-platform/independent-daily.mjs';
import {createPaperIntraday} from '../platform/quant-factor-platform/paper-intraday.mjs';

const root=fileURLToPath(new URL('../',import.meta.url)),python=process.env.PYTHON||'python';
const library=JSON.parse(readFileSync(join(root,'platform/quant-factor-platform/config/stock-library.json'),'utf8').replace(/^\uFEFF/,''));
const directory=join(root,'outputs/live-market-data/qa/paper-quote-gaps-20261203');mkdirSync(directory,{recursive:true});
const report={startedAt:new Date().toISOString(),state:'running',poolVersion:library.version,stocks:[],daily:null,minute:[],automaticSettingsChanged:false,accountWrites:0};
const save=()=>writeFileSync(join(directory,'progress.json'),JSON.stringify(report,null,2)+'\n');
const targets=library.stocks.filter(s=>s.quote&&!s.daily);report.stocks=targets.map(({code,name})=>({code,name}));save();
const daily=createIndependentDaily({projectRoot:root,python});
const missing=targets.filter(s=>!existsSync(join(root,'outputs/live-market-data/providers/sina/daily-raw/cache',s.code+'.json'))).map(s=>s.code);
if(missing.length){const result=daily.start({expected_library_version:library.version,codes:missing});if(!result.accepted)throw Error(result.reason);report.daily={accepted:true,requested:missing.length};save();}
else report.daily={accepted:false,requested:0,note:'目标股票历史缓存已经存在，保留原文件'};
const minutes=createPaperIntraday({projectRoot:root,python});let cursor=0;
await Promise.all(Array.from({length:2},async()=>{
  while(cursor<targets.length){
    const stock=targets[cursor++],result=await minutes.refresh(stock.code,'sina');
    report.minute.push({code:stock.code,name:stock.name,state:result.state,count:result.data?.rows.length||0,sourceTime:result.data?.sourceTime||null,error:result.error});save();
    console.log(JSON.stringify({processed:report.minute.length,total:targets.length,code:stock.code,state:result.state,count:result.data?.rows.length||0}));
    await new Promise(r=>setTimeout(r,600));
  }
}));
if(missing.length){const end=Date.now()+365000;while(daily.status().active&&Date.now()<end)await new Promise(r=>setTimeout(r,1000));report.daily=daily.status();}
report.finishedAt=new Date().toISOString();report.state=report.minute.every(r=>r.count>0)&&targets.every(s=>existsSync(join(root,'outputs/live-market-data/providers/sina/daily-raw/cache',s.code+'.json')))?'completed':'partial';save();
console.log(JSON.stringify({state:report.state,target:targets.length,minutesReady:report.minute.filter(r=>r.count>0).length,dailyState:report.daily.state}));
if(report.state!=='completed')process.exitCode=1;
