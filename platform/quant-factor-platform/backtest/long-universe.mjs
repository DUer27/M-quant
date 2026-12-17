import {readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {KLINE_STRATEGY_SPEC} from './spec.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const fail=message=>Object.assign(Error(message),{status:409,code:'HISTORICAL_UNIVERSE_REQUIRED'});

// 共用原价数据库不变；外部成分单独冻结、核验并纳入运行身份。
export function resolveLongUniverse(projectRoot,{strategyId,universeId,period},baseUniverse){
  if(universeId===baseUniverse)return null;
  if(baseUniverse!=='all_a'||universeId!=='csi300'||strategyId!==KLINE_STRATEGY_SPEC.id)
    throw fail(`年度行情池为 ${baseUniverse}，本策略尚无 ${universeId} 的匹配成分与因子计算入口`);
  const directory=join(projectRoot,'outputs/strategy-pool-data');
  const manifestFile=join(directory,'membership-manifest.json'),file=join(directory,'memberships/000300.json');
  const aliasesFile=join(projectRoot,'outputs/long-backtest/pipeline/verified-symbol-mappings.csv');
  if(!existsSync(manifestFile)||!existsSync(file)||!existsSync(aliasesFile))throw fail('缺少沪深300历史成分清单、数据文件或证券身份映射');
  const manifestBytes=readFileSync(manifestFile),bytes=readFileSync(file),aliasBytes=readFileSync(aliasesFile);
  const entry=JSON.parse(manifestBytes.toString('utf8').replace(/^\uFEFF/,'')).memberships?.find(row=>row.indexCode==='000300');
  if(entry?.file!=='memberships/000300.json'||entry.sha256!==hash(bytes))throw fail('沪深300历史成分SHA-256与清单不符');
  const data=JSON.parse(bytes.toString('utf8'));
  if(data.schema!=='mquant-historical-membership.v1'||data.indexCode!=='000300'||data.membershipPolicy!=='official_adjustments_reconstructed'
    ||data.audit?.usesLatestConstituentsAsHistorical!==false||!Array.isArray(data.events)||!data.events.length
    ||!Array.isArray(data.calendar)||data.calendar.some((day,i)=>!/^\d{4}-\d{2}-\d{2}$/.test(day)||i&&day<=data.calendar[i-1])
    ||data.period?.start>period.start||data.period?.end<period.end)throw fail('沪深300历史成分来源、逐日日历或区间证据不完整');
  const lines=aliasBytes.toString('utf8').replace(/^\uFEFF/,'').trim().split(/\r?\n/),columns=lines.shift().split(','),aliases={};
  if(!['oldCode','canonicalCode','verificationStatus'].every(key=>columns.includes(key)))throw fail('证券身份映射列缺失');
  for(const line of lines){const cells=line.split(','),row=Object.fromEntries(columns.map((key,i)=>[key,cells[i]]));
    if(row.verificationStatus==='verified'){
      if(!/^\d{6}$/.test(row.oldCode)||!/^\d{6}$/.test(row.canonicalCode)||aliases[row.oldCode]&&aliases[row.oldCode]!==row.canonicalCode)throw fail('证券身份映射冲突');
      aliases[row.oldCode]=row.canonicalCode;
    }
  }
  const members={},lowMemory=process.env.MQUANT_LOW_MEMORY==='1';
  for(const day of data.calendar){
    const codes=data.memberships?.[day];
    if(!Array.isArray(codes)||codes.length!==300||codes.some(code=>!/^\d{6}$/.test(code)))throw fail(day+' 沪深300历史成分不完整');
    const normalized=codes.map(code=>aliases[code]||code);
    if(new Set(normalized).size!==300)throw fail(day+' 沪深300证券映射后重复');
    normalized.sort();
    const rows=()=>normalized.map(code=>({code,available_at:day+'T15:00:00+08:00',source:'official_adjustments_reconstructed:'+entry.sha256}));
    if(lowMemory)Object.defineProperty(members,day,{enumerable:true,get:rows});
    else members[day]=rows();
  }
  const sourceFiles=[{file:'outputs/strategy-pool-data/membership-manifest.json',sha256:hash(manifestBytes)},
    {file:'outputs/strategy-pool-data/memberships/000300.json',sha256:entry.sha256},
    {file:'outputs/long-backtest/pipeline/verified-symbol-mappings.csv',sha256:hash(aliasBytes)}];
  const identity={universeId,policy:data.membershipPolicy,sourceFiles};
  return {members,files:[manifestFile,file,aliasesFile],identity:{...identity,sha256:hash(JSON.stringify(identity))}};
}

export function inspectLongUniverse(projectRoot,input,manifest){
  try{
    const binding=resolveLongUniverse(projectRoot,input,manifest?.universe?.id||'all_a');
    return {available:true,universeId:input.universeId,binding:binding?.identity||null};
  }catch(error){return {available:false,universeId:input.universeId,code:error.code||'HISTORICAL_UNIVERSE_REQUIRED',message:error.message};}
}
