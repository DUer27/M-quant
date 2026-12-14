// 逐项核对磁盘成功任务、SQLite归档类别和输入身份；不重跑策略或改写报告。
import {existsSync,readdirSync,readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createResultsDatabase} from '../platform/quant-factor-platform/backtest/results-database.mjs';

const root=resolve(fileURLToPath(new URL('..',import.meta.url))),output=join(root,'outputs/audits/three-year-integration-20261212');
mkdirSync(output,{recursive:true});const database=createResultsDatabase({projectRoot:root});
try{
  const sync=database.sync(),records=new Map();let offset=0,page;
  do{page=database.list({limit:100,offset});for(const row of page.runs)records.set(row.id,row);offset+=page.runs.length;}while(offset<page.total);
  const matched=[],errors=[];
  for(const [engine,folder]of Object.entries({core:'core-backtest',annual:'long-backtest',short:'short-backtest'})){
    const directory=join(root,'outputs',folder,'runs');if(!existsSync(directory))continue;
    for(const entry of readdirSync(directory,{withFileTypes:true})){
      const file=join(directory,entry.name,'job.json');if(!entry.isDirectory()||!existsSync(file))continue;
      const job=JSON.parse(readFileSync(file,'utf8'));if(job.status!=='succeeded')continue;
      const id=engine+':'+job.runId,row=records.get(id),strategyId=job.strategyId||job.config?.strategy?.id||job.config?.strategyId;
      const problems=[];
      if(!row)problems.push('成功任务缺少结果数据库记录');
      else{
        if(row.engine!==engine)problems.push('归档类别不符');
        if(row.snapshotId!==job.snapshotId)problems.push('输入快照不符');
        if(strategyId&&row.strategyId!==strategyId)problems.push('策略身份不符');
        if(job.config?.universe?.id&&row.universeId!==job.config.universe.id)problems.push('股票池不符');
        if(job.config?.period?.start&&row.requestedStart!==job.config.period.start)problems.push('请求起点不符');
        if(job.config?.period?.end&&row.requestedEnd!==job.config.period.end)problems.push('请求终点不符');
      }
      const item={id,strategyId:row?.strategyId,engine,snapshotId:job.snapshotId,requestedRange:{start:row?.requestedStart,end:row?.requestedEnd},observations:row?.observations};
      if(problems.length)errors.push({...item,problems});else matched.push(item);
    }
  }
  const result={schema:'mquant-successful-archive-audit.v1',checkedAt:new Date().toISOString(),status:sync.rejected===0&&errors.length===0?'passed':'failed',sync,successfulTasks:matched.length+errors.length,matched:matched.length,errors,records:matched};
  writeFileSync(join(output,'database-audit.json'),JSON.stringify(result,null,2));
  console.log(JSON.stringify({status:result.status,successfulTasks:result.successfulTasks,matched:result.matched,rejected:sync.rejected,errors}));
  if(result.status!=='passed')process.exitCode=1;
}finally{database.close();}
