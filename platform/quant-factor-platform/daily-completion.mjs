import {readFileSync,statSync} from 'node:fs';
import {join} from 'node:path';
const cache=new Map();
const read=path=>JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
export function completedDailySummary(run,results){
  if(!results||!/^[a-f0-9-]{16,64}$/.test(results.run_id||'')||run?.run_id!==results.run_id||!['ready','partial'].includes(run.state)||!run.finished_at||!Array.isArray(results.stocks)||!results.stocks.length||results.stocks.length>8000)return null;
  const coverage={total:results.stocks.length,processed:results.stocks.length,fresh:0,stale:0,failed:0},codes=new Set();
  for(const row of results.stocks){if(!/^\d{6}$/.test(row.code)||codes.has(row.code)||!['fresh','stale','failed'].includes(row.state))return null;codes.add(row.code);coverage[row.state]++;}
  if(Object.keys(coverage).some(key=>run.coverage?.[key]!==coverage[key])||run.checked_date!==results.expected_date||!Number.isFinite(Date.parse(run.finished_at)))return null;
  if((run.state==='ready'||run.scope_complete===true||run.universe_complete===true)&&coverage.fresh!==coverage.total)return null;
  const keys=['schema','mode','run_id','state','started_at','finished_at','checked_date','expected_date','stage_index','stage_size','universe_total','universe_complete','scope_complete','universe_review','successful_days','paper_publication'];
  return {...Object.fromEntries(keys.filter(key=>run[key]!==undefined).map(key=>[key,run[key]])),coverage,recent_failures:results.stocks.filter(row=>row.state!=='fresh').slice(-20)};
}
export function readDailyCompletion(runtime){
  try{
    const file=join(runtime,'all-market-daily/results.json'),stat=statSync(file),key=stat.size+':'+stat.mtimeMs;
    const saved=cache.get(runtime);if(saved?.key===key){const s=statSync(saved.runFile);if(saved.runStamp===s.size+':'+s.mtimeMs)return saved.value;}
    const results=read(file);if(!/^[a-f0-9-]{16,64}$/.test(results.run_id||''))return null;
    const runFile=join(runtime,'all-market-daily/runs',results.run_id+'.json'),s=statSync(runFile),run=read(runFile);
    const value=completedDailySummary(run,results);cache.set(runtime,{key,value,runFile,runStamp:s.size+':'+s.mtimeMs});return value;
  }catch{return null;}
}
