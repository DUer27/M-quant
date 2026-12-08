import {existsSync,readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {canonicalJson} from './contracts.mjs';
const HEX=/^[a-f0-9]{64}$/;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const read=file=>JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const fail=(message,status=400)=>Object.assign(Error(message),{status,code:'INPUT_ARCHIVE_INVALID'});
const day=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
export const INPUT_ARCHIVE_ISOLATION=Object.freeze({namespace:'paper-backtest-inputs',readOnlySource:true,immutableVersions:true,resultsStoredSeparately:true,accountsStoredSeparately:true,selectionChangesAccounts:false});

// Catalog only the configured input namespace. No recursive discovery of QA, raw market or accounts.
export function createPaperInputArchive({projectRoot,storageRoot,resolveInput}={}){
  function entry(id){
    const directory=join(storageRoot,'snapshots',id);
    try{
      if(!existsSync(join(directory,'data.json')))throw Error('档案数据文件缺失');
      const m=read(join(directory,'manifest.json'));
      if(m.schema!=='paper-backtest-input-manifest.v1'||m.snapshotId!==id||m.sha256!==id||m.dataSource!=='paper-daily'||!day(m.period?.start)||!day(m.period?.end)||m.period.start>m.period.end||!Number.isSafeInteger(m.stocks)||m.stocks<=0||!Number.isSafeInteger(m.sessions)||m.sessions<=0||!Array.isArray(m.strategies)||!Number.isFinite(Date.parse(m.createdAt)))throw Error('档案清单身份、区间或计数无效');
      return {snapshotId:id,status:'saved',verification:'verify_on_open',createdAt:m.createdAt,period:m.period,stocks:m.stocks,sessions:m.sessions,bytes:m.bytes,
        dataSource:'paper-daily',strategies:m.strategies,counts:m.inputBinding?.counts,metadataSnapshotId:m.inputBinding?.metadataSnapshotId,publicationTarget:m.inputBinding?.publicationTarget};
    }catch(error){return {snapshotId:id,status:'unavailable',verification:'blocked',createdAt:null,reason:error.code==='ENOENT'?'档案清单缺失，未完成版本不可使用':error.message};}
  }
  function list(input={}){
    if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!['offset','limit'].includes(key)))throw fail('数据档案列表仅接受分页参数');
    const offset=input.offset===undefined?0:Number(input.offset),limit=input.limit===undefined?20:Number(input.limit);
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>50)throw fail('数据档案分页参数无效');
    const base=join(storageRoot,'snapshots');
    const rows=existsSync(base)?readdirSync(base,{withFileTypes:true}).filter(item=>item.isDirectory()&&HEX.test(item.name)).map(item=>entry(item.name)).sort((a,b)=>(b.createdAt||'').localeCompare(a.createdAt||'')||a.snapshotId.localeCompare(b.snapshotId)):[];
    return {schema:'paper-input-archives.v1',isolation:INPUT_ARCHIVE_ISOLATION,total:rows.length,offset,limit,archives:rows.slice(offset,offset+limit)};
  }
  function references(id){
    const base=join(projectRoot,'outputs/core-backtest/runs'),runs=[];let unreadable=0;
    if(existsSync(base))for(const item of readdirSync(base,{withFileTypes:true}).filter(item=>item.isDirectory()&&UUID.test(item.name))){
      try{
        const folder=join(base,item.name),job=read(join(folder,'job.json'));
        if(job.snapshotId!==id||job.dataSource!=='paper-daily'||job.status!=='succeeded')continue;
        const report=read(join(folder,'result.json'));
        if(job.runId!==item.name||report.runId!==item.name||report.status!=='succeeded'||report.provenance?.inputDataSource!=='paper-daily'||report.provenance.snapshotId!==id||report.configHash!==job.configHash||report.strategy?.id!==job.strategyId||canonicalJson(report.config)!==canonicalJson(job.config))continue;
        runs.push({runId:item.name,strategyId:job.strategyId,strategyName:report.strategy.name,period:job.config.period,createdAt:job.createdAt,finishedAt:job.finishedAt||report.finishedAt,status:'succeeded',snapshotId:id,dataSource:'paper-daily'});
      }catch{unreadable++;}
    }
    return {runs:runs.sort((a,b)=>(b.finishedAt||b.createdAt||'').localeCompare(a.finishedAt||a.createdAt||'')),unreadable};
  }
  function detail(id){
    if(!HEX.test(id||''))throw fail('数据档案版本ID无效');
    const {manifest,snapshot}=resolveInput(id),saved=entry(id);
    if(saved.status!=='saved')throw fail(saved.reason,409);
    const linked=references(id),binding=snapshot.paperInput;
    return {schema:'paper-input-archive.v1',...saved,verification:'sha256_verified',isolation:INPUT_ARCHIVE_ISOLATION,
      source:{publicationRunId:binding.publicationRunId,publicationTarget:binding.publicationTarget,publicationSha256:binding.publicationSha256,metadataSnapshotId:binding.metadataSnapshotId,
        formulaSha256:binding.factorRebuild.formulaSha256,scriptSha256:binding.factorRebuild.scriptSha256,warmupStart:manifest.period.warmupStart},
      runs:linked.runs,unreadableRunFiles:linked.unreadable,
      boundary:'本档案保存回测输入及来源，不包含模拟账户。关联记录仅匹配相同来源和数据SHA；切换数据档案不会重绑已有回测或模拟账户。'};
  }
  return {list,detail};
}
