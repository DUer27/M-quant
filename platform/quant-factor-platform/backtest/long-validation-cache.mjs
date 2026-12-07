import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync,renameSync,rmSync,statSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {gzipSync,gunzipSync} from 'node:zlib';

const SCHEMA='mquant-long-validation-cache.v1';
const digest=value=>createHash('sha256').update(value).digest('hex');
const AUDIT_SOURCES=['long-validation-cache.mjs','long-data.mjs','contracts.mjs','spec.mjs','corporate-actions.mjs','market-rules.mjs','factor-availability.mjs'];
const AUDIT_VERSION=digest(AUDIT_SOURCES.map(name=>name+'\n'+readFileSync(new URL(name,import.meta.url),'utf8')).join('\n'));

// 文件身份包含纳秒级修改/元数据时间；替换、原位修改或恢复旧mtime都会使凭证失效。
export function longSnapshotStamp(file){
  const stamp=path=>{const info=statSync(path,{bigint:true});return ['dev','ino','size','mtimeNs','ctimeNs'].map(key=>String(info[key])).join(':');};
  return [stamp(file),...['-wal','-journal'].map(suffix=>{try{return stamp(file+suffix);}catch(error){if(error.code==='ENOENT')return 'absent';throw error;}})].join('|');
}

export function createLongValidationCache({projectRoot,database,snapshotId}){
  const stamp=longSnapshotStamp(database),root=join(projectRoot,'outputs/long-backtest/validation-cache',snapshotId);
  const identity={schema:SCHEMA,snapshotId,database:resolve(database),stamp};
  const unchanged=()=>{try{return longSnapshotStamp(database)===stamp;}catch{return false;}};
  function read(name){
    try{
      const record=JSON.parse(gunzipSync(readFileSync(join(root,name)),{maxOutputLength:128*1024*1024}).toString('utf8'));
      return unchanged()&&Object.entries(identity).every(([key,value])=>record[key]===value)?record:null;
    }catch{return null;}
  }
  function write(name,payload){
    let temporary;
    try{
      if(!unchanged())return false;
      mkdirSync(root,{recursive:true});temporary=join(root,name+'.'+randomUUID()+'.tmp');
      writeFileSync(temporary,gzipSync(JSON.stringify({...identity,...payload}),{level:1}),{flag:'wx'});
      if(!unchanged())return false;
      renameSync(temporary,join(root,name));return true;
    }catch{return false;} // 缓存不可写只影响加速，不阻断真实回测。
    finally{if(temporary)try{rmSync(temporary,{force:true});}catch{}}
  }
  const auditKey=(config,factorMode)=>digest(JSON.stringify({version:AUDIT_VERSION,strategy:config.strategy.id,
    start:config.period.start,end:config.period.end,universe:config.universe,factorMode}));
  return {
    unchanged,
    hashVerified:()=>read('integrity.json.gz')?.sha256===snapshotId,
    saveHash:()=>write('integrity.json.gz',{sha256:snapshotId,verifiedAt:new Date().toISOString()}),
    readAudit(config,factorMode){
      const key=auditKey(config,factorMode),record=read('audit-'+key+'.json.gz');
      if(!record||record.key!==key||record.validatorVersion!==AUDIT_VERSION||!record.audit||record.audit.status!=='verified_long_snapshot'
        ||!Array.isArray(record.dates)||!Array.isArray(record.codes)||record.codes.some(code=>typeof code!=='string')||!record.universes)return null;
      try{
        const universes={};
        for(const date of record.dates){
          const indices=record.universes[date];
          if(!Array.isArray(indices)||indices.some(index=>!Number.isInteger(index)||index<0||index>=record.codes.length))return null;
          universes[date]=indices.map(index=>record.codes[index]);
        }
        return {dates:record.dates,baseDate:record.baseDate,universes,audit:record.audit,verifiedAt:record.verifiedAt};
      }catch{return null;}
    },
    saveAudit(config,factorMode,data){
      const key=auditKey(config,factorMode),unique=new Set();
      for(const members of Object.values(data.universes))for(const code of members)unique.add(code);
      const codes=[...unique].sort(),indices=new Map(codes.map((code,index)=>[code,index]));
      // 用证券索引压缩逐日股票池；不把几百万条行情或因子复制进缓存。
      const universes=Object.fromEntries(data.dates.map(date=>[date,data.universes[date].map(code=>indices.get(code))]));
      return write('audit-'+key+'.json.gz',{key,validatorVersion:AUDIT_VERSION,dates:data.dates,baseDate:data.baseDate,codes,universes,audit:data.audit,verifiedAt:new Date().toISOString()});
    },
  };
}
