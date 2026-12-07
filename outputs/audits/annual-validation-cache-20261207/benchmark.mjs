// 只测真实冻结数据库的打开与数据核验；不执行策略或写回测结果/账户。
import {readFileSync,writeFileSync,statSync} from 'node:fs';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {openLongDataset,prepareLongConfig,auditLongData} from '../../../platform/quant-factor-platform/backtest/long-data.mjs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../../..'),output=dirname(fileURLToPath(import.meta.url));
const manifestPath=join(root,'outputs/long-backtest/latest-snapshot.json'),manifestText=readFileSync(manifestPath,'utf8'),manifest=JSON.parse(manifestText);
const database=join(root,'outputs/long-backtest/snapshots',manifest.snapshotId,'data.sqlite');
const stamp=()=>{const s=statSync(database,{bigint:true});return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].map(String).join(':');};
const initialStamp=stamp(),config=prepareLongConfig().config;
function load(label){
  const start=performance.now(),dataset=openLongDataset(root,{onProgress:progress=>console.log(JSON.stringify({label,...progress}))}),opened=performance.now();
  try{
    const data=auditLongData(dataset.store,config,{onProgress:progress=>console.log(JSON.stringify({label,...progress}))}),audited=performance.now();
    const hash=createHash('sha256');for(const date of data.dates)hash.update(date+':'+data.universes[date].join(',')+'\n');
    const {validation,...audit}=data.audit;
    return {openMs:Math.round(opened-start),auditMs:Math.round(audited-opened),totalMs:Math.round(audited-start),
      validation,days:data.dates.length,barRows:audit.barRows,factorRows:audit.factorRows,universeSha256:hash.digest('hex'),
      auditSha256:createHash('sha256').update(JSON.stringify(audit)).digest('hex')};
  }finally{dataset.close();}
}
const cold=load('first'),warm=load('repeat'),unchanged=stamp()===initialStamp&&readFileSync(manifestPath,'utf8')===manifestText;
const equivalent=cold.universeSha256===warm.universeSha256&&cold.auditSha256===warm.auditSha256;
const receipt={schema:'annual-validation-cache-benchmark.v1',createdAt:new Date().toISOString(),scope:'local_database_open_and_audit_only',
  snapshotId:manifest.snapshotId,databaseBytes:Number(statSync(database).size),period:config.period,cold,warm,sourceUnchanged:unchanged,equivalent};
if(!equivalent||!unchanged||warm.validation.mode!=='cached'||warm.validation.integrity!=='cached')throw Error('缓存加速或等价性核验失败');
writeFileSync(join(output,'benchmark.json'),JSON.stringify(receipt,null,2)+'\n');console.log(JSON.stringify(receipt));
