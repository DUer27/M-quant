import {existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';

// Data demand only. This controller never receives or changes an execution account.
export function createStrategyCollection({projectRoot,desk,now=()=>new Date()}){
  const file=join(projectRoot,'outputs/live-market-data/strategy-collection/settings.json');
  let enabled=false,storageError=null;
  try{if(existsSync(file)){const saved=JSON.parse(readFileSync(file,'utf8'));if(saved.schema!=='strategy.collection.v1'||typeof saved.enabled!=='boolean')throw Error();enabled=saved.enabled;}}
  catch{storageError='策略采集设置不可读，已停止跟随；原文件保留';}
  function status(){
    let account,reason=storageError;
    try{account=desk.status();}catch{reason=reason||'当前策略账户不可读';}
    const profile=account?.accountSetup;
    let codes=[];
    if(!reason){
      if(!account?.available||account.source!=='external'||account.executionPolicy!=='snapshot-delta-paper.v1'||!profile?.strategyId)reason='请先创建或恢复一个实际报价策略账户';
      else{
        codes=(account.quotes||[]).map(q=>q.code).sort();
        if(!codes.length||codes.length>50||new Set(codes).size!==codes.length||codes.some(c=>!/^(00|30|60)\d{4}$/.test(c))||!Array.isArray(profile.targets)||profile.targets.length!==codes.length||profile.targets.some(t=>!codes.includes(t.symbol)))reason='策略股票池无效或超出50只已适配沪深股票';
      }
    }
    if(reason)codes=[];
    const poolRevision=createHash('sha256').update(JSON.stringify({accountId:account?.id||null,profile,codes})).digest('hex').slice(0,20);
    return {schema:'strategy.collection.v1',enabled,ready:!reason,state:reason?'waiting':enabled?'following':'disabled',reason,
      accountId:account?.id||null,accountName:account?.accountName||profile?.strategyName||null,strategyId:profile?.strategyId||null,
      codes,targetCount:codes.length,poolRevision,requirements:{quotes:true,minutes:true,daily:'published-cache',minutePurpose:'observation'},
      note:'报价和分钟跟随当前已创建的策略账户；日K读取采集中心已发布历史。选股仍使用策略原复权与准入口径，采集不启用交易。',brokerExecutionAllowed:false};
  }
  function check(body){const current=status();if(!current.ready)throw Error(current.reason);if(body.expected_account_id!==current.accountId||body.expected_strategy_pool!==current.poolRevision)throw Error('策略账户或股票池已变化，请刷新后重试');return current;}
  function settings(body){
    if(storageError)throw Error(storageError);
    if(typeof body.enabled!=='boolean')throw Error('请提供策略采集开关');
    if(body.enabled)check(body);
    const value={schema:'strategy.collection.v1',enabled:body.enabled,updatedAt:now().toISOString()};
    mkdirSync(join(file,'..'),{recursive:true});const temp=file+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(value,null,2));renameSync(temp,file);enabled=body.enabled;return status();
  }
  return {status,check,settings};
}

export function applyStrategyCollectionPool(config,demand){
  if(!demand?.enabled)return config;
  const codes=demand.ready?demand.codes:[];
  return {...config,codes:[...codes],minute_codes:[...codes],minute_audit_codes:codes.slice(0,3),
    pool_version:'strategy-'+demand.poolRevision,pool_id:'strategy-'+(demand.accountId||'waiting'),
    label:'策略股票池 · '+codes.length+'只',strategy_collection:demand,
    ...(codes.length?{}:{automatic_enabled:false})};
}
