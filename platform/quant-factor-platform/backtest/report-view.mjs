import {existsSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {pipeline} from 'node:stream/promises';

// 只裁剪展示载荷；完整计算结果和账本始终保存在 result.json 中。
export function createReportView(report){
  const fields=['status','runId','name','strategy','config','configHash','createdAt','finishedAt',
    'observations','actualRange','initial','metrics','metricAvailability','periods','yearly',
    'series','finalAccount','fees','corporateActions','dataAudit','checks','provenance','artifacts'];
  const view=Object.fromEntries(fields.filter(key=>report[key]!==undefined).map(key=>[key,report[key]]));
  const counts=Object.fromEntries(['events','fills','orders','signals','daily','closedPositions','corporateActionLedger']
    .map(key=>[key,report[key]?.length||0]));
  return {...view,view:{schema:'backtest-report-view.v1',complete:false,eventLimit:100,fillLimit:200},counts,
    events:(report.events||[]).slice(-100),fills:(report.fills||[]).slice(-200)};
}

export function saveReportView(directory,report){
  const target=join(directory,'summary.json'),temp=target+'.'+randomUUID()+'.tmp';
  writeFileSync(temp,JSON.stringify(createReportView(report)));
  renameSync(temp,target);
}

export function readReportView(directory){
  const target=join(directory,'summary.json');
  if(existsSync(target))return JSON.parse(readFileSync(target,'utf8'));
  const report=JSON.parse(readFileSync(join(directory,'result.json'),'utf8'));
  const view=createReportView(report);
  // 旧报告首次读取时生成摘要；只读部署仍可返回结果，不要求重跑回测。
  try{saveReportView(directory,report);}catch{}
  return view;
}

export function completedProgress(job){
  return job.status==='succeeded'?{...job,progress:{...job.progress,phase:'completed'}}:job;
}

export async function streamReportExport(res,file,runId){
  res.writeHead(200,{'Content-Type':'application/json; charset=utf-8',
    'Content-Disposition':`attachment; filename="m-quant-${runId}.json"`,'Cache-Control':'no-store'});
  await pipeline(createReadStream(file),res);
}
