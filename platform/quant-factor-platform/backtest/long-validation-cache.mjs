import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync,renameSync,rmSync,statSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {gzipSync,gunzipSync} from 'node:zlib';
import {FIRST_STRATEGY_SPEC} from './spec.mjs';

const SCHEMA='mquant-long-validation-cache.v1';
const digest=value=>createHash('sha256').update(value).digest('hex');
const AUDIT_SOURCES=['long-validation-cache.mjs','long-data.mjs','long-data-validation.mjs','long-universe.mjs','corporate-actions.mjs','market-rules.mjs'];
const AUDIT_VERSION=digest(AUDIT_SOURCES.map(name=>name+'\n'+readFileSync(new URL(name,import.meta.url),'utf8')).join('\n'));
const FACTOR_REQUIREMENTS={id:FIRST_STRATEGY_SPEC.id,variant:FIRST_STRATEGY_SPEC.variant,weights:FIRST_STRATEGY_SPEC.factorWeights};
const FACTOR_VERSION=digest(AUDIT_VERSION+readFileSync(new URL('factor-availability.mjs',import.meta.url),'utf8')+JSON.stringify(FACTOR_REQUIREMENTS));

// 文件身份包含纳秒级修改/元数据时间；替换、原位修改或恢复旧mtime都会使凭证失效。
export function longSnapshotStamp(file){
  const stamp=path=>{const info=statSync(path,{bigint:true});return ['dev','ino','size','mtimeNs','ctimeNs'].map(key=>String(info[key])).join(':');};
  return [stamp(file),...['-wal','-journal'].map(suffix=>{try{return stamp(file+suffix);}catch(error){if(error.code==='ENOENT')return 'absent';throw error;}})].join('|');
}

export function createLongValidationCache({projectRoot,database,snapshotId,dependencyFiles=[]}){
  const stamp=longSnapshotStamp(database),root=join(projectRoot,'outputs/long-backtest/validation-cache',snapshotId);
  const identity={schema:SCHEMA,snapshotId,database:resolve(database),stamp};
  const dependencies=dependencyFiles.map(file=>({file:resolve(file),stamp:longSnapshotStamp(file)}));
  const binding=digest(JSON.stringify(dependencies));
  const unchanged=()=>{try{return longSnapshotStamp(database)===stamp&&dependencies.every(row=>longSnapshotStamp(row.file)===row.stamp);}catch{return false;}};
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
  const marketKey=config=>digest(JSON.stringify({version:AUDIT_VERSION,binding,start:config.period.start,end:config.period.end,
    universe:{id:config.universe.id,membership:config.universe.membership,includeDelisted:config.universe.includeDelisted}}));
  const factorKey=config=>digest(JSON.stringify({version:FACTOR_VERSION,market:marketKey(config),
    minListedTradingDays:config.universe.minListedTradingDays,excludeST:config.universe.excludeST,requirements:FACTOR_REQUIREMENTS}));
  return {
    unchanged,
    coordinationKey:(kind,config)=>digest(JSON.stringify({identity,kind,key:config?marketKey(config):'integrity'})),
    hashVerified:()=>read('integrity.json.gz')?.sha256===snapshotId,
    saveHash:()=>write('integrity.json.gz',{sha256:snapshotId,verifiedAt:new Date().toISOString()}),
    readMarket(config){
      const key=marketKey(config),record=read('market-'+key+'.json.gz');
      if(!record||record.key!==key||record.validatorVersion!==AUDIT_VERSION||!record.audit||!Array.isArray(record.dates)||!Array.isArray(record.codes)||!record.eligibility)return null;
      try{
        if(new Set(record.codes).size!==record.codes.length||record.codes.some(code=>typeof code!=='string'||!/^\d{6}$/.test(code)))return null;
        const eligibility={};
        for(const date of record.dates){
          const row=record.eligibility[date];
          if(!row||!Array.isArray(row.members)||!Array.isArray(row.listedSessions)||!Array.isArray(row.st)||row.members.length!==row.listedSessions.length||row.members.length!==row.st.length||new Set(row.members).size!==row.members.length
            ||row.members.some(index=>!Number.isInteger(index)||index<0||index>=record.codes.length)||row.listedSessions.some(count=>!Number.isInteger(count)||count<1)||row.st.some(value=>value!==0&&value!==1))return null;
          eligibility[date]={codes:row.members.map(index=>record.codes[index]),listedSessions:row.listedSessions,st:row.st};
        }
        return {dates:record.dates,baseDate:record.baseDate,eligibility,audit:record.audit,verifiedAt:record.verifiedAt};
      }catch{return null;}
    },
    saveMarket(config,data){
      const key=marketKey(config),unique=new Set();for(const row of Object.values(data.eligibility))for(const code of row.codes)unique.add(code);
      const codes=[...unique].sort(),indices=new Map(codes.map((code,index)=>[code,index]));
      const eligibility=Object.fromEntries(data.dates.map(date=>{const row=data.eligibility[date];return [date,{members:row.codes.map(code=>indices.get(code)),listedSessions:row.listedSessions,st:row.st}];}));
      return write('market-'+key+'.json.gz',{key,validatorVersion:AUDIT_VERSION,dates:data.dates,baseDate:data.baseDate,codes,eligibility,audit:data.audit,verifiedAt:new Date().toISOString()});
    },
    readFactors(config){
      const key=factorKey(config),record=read('factors-'+key+'.json.gz');
      if(!record||record.key!==key||record.validatorVersion!==FACTOR_VERSION||!Number.isInteger(record.factorRows)||record.factorRows<0||!Number.isInteger(record.originalUndefinedRows)||record.originalUndefinedRows<0||record.originalUndefinedRows>record.factorRows)return null;
      return {factorRows:record.factorRows,originalUndefinedRows:record.originalUndefinedRows,verifiedAt:record.verifiedAt};
    },
    saveFactors(config,data){const key=factorKey(config);return write('factors-'+key+'.json.gz',{key,validatorVersion:FACTOR_VERSION,...data,verifiedAt:new Date().toISOString()});},
  };
}
