import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {newPaperExecution,executePaperAction,paperExecutionView,auditPaperExecution,paperHash} from './paper-execution.mjs';
const uuid=id=>typeof id==='string'&&/^[0-9a-f-]{36}$/.test(id);
export function createPaperDesk({projectRoot,now=()=>new Date(),timers=true,storageDirectory}={}) {
  const dir=storageDirectory||join(projectRoot,'outputs/live-market-data/paper-desk'),index=join(dir,'active.json');
  const read=file=>existsSync(file)?JSON.parse(readFileSync(file,'utf8')):null;
  const atomic=(file,data)=>{mkdirSync(dir,{recursive:true});const tmp=file+'.'+randomUUID()+'.tmp';writeFileSync(tmp,JSON.stringify(data,null,2));renameSync(tmp,file);};
  const path=id=>{if(!uuid(id))throw Error('账户编号无效');return join(dir,id+'.json');};
  const load=()=>{const active=read(index);if(!active)return null;const s=read(path(active.id));if(!s||s.id!==active.id)throw Error('当前账户文件缺失，请从历史账户恢复');return s;};
  const stamp=()=>now().toISOString();
  const status=()=>paperExecutionView(load(),{now:stamp()});
  function accounts() {
    const files=existsSync(dir)?readdirSync(dir).filter(name=>/^[0-9a-f-]{36}\.json$/.test(name)):[];
    let activeId=null,indexProblem=null;try{activeId=read(index)?.id||null;if(activeId&&!uuid(activeId))throw Error('invalid');}catch{activeId=null;indexProblem='当前账户索引异常，可恢复已保存的健康账户';}let activeRevision=null;try{if(uuid(activeId))activeRevision=read(path(activeId))?.revision??null;}catch{}
    return {activeId,activeRevision,indexProblem,accounts:files.map(file=>{try{const s=read(join(dir,file));return {id:s.id,accountName:s.accountName||null,strategyId:s.accountSetup?.strategyId||null,source:s.source,codes:s.instruments.map(i=>i.code),revision:s.revision,updatedAt:s.updatedAt,integrity:auditPaperExecution(s)};}catch{return{id:file.slice(0,-5),integrity:{ok:false,errors:['文件不可读']}};}}).sort((a,b)=>String(b.updatedAt||'').localeCompare(String(a.updatedAt||'')))};
  }
  function begin(body) {
    return beginAccount(body);
  }
  function beginFromSetup(body,setup) {return beginAccount({...body,source:setup.mode,count:setup.count,codes:setup.mode==='external'?setup.codes:undefined,initialCash:setup.initialCash,executionPolicy:setup.mode==='external'?'snapshot-delta-paper.v1':undefined,provider:setup.provider,virtualTime:setup.mode==='external'?stamp():undefined},setup);}
  function beginAccount(body,setup) {
    if(!/^[A-Za-z0-9._:-]{1,120}$/.test(body.request_id||''))throw Error('请提供新建请求编号');
    const list=accounts();
    for(const summary of list.accounts){let stored;try{stored=read(path(summary.id));}catch{continue;}if(stored?.createRequest===body.request_id){if(stored.createHash!==paperHash(body))throw Error('新建请求编号内容冲突');if(list.activeId!==stored.id)throw Error('该新建请求已成功，但当前账户已切换；请从账户列表查看');return {...paperExecutionView(stored,{now:stamp()}),duplicate:true};}}
    if(list.activeId&&((body.expected_id||null)!==list.activeId||(body.expected_revision??null)!==list.activeRevision))throw Error('账户已变化，请刷新后新建');
    if(list.accounts.length>=100)throw Error('本模块已达100个账户，请先导出归档');
    const count=body.count??3;if(!Number.isInteger(count)||count<1||count>50)throw Error('虚拟股票数需为1—50');
    const s=newPaperExecution({source:body.source||'virtual',codes:body.source==='external'?body.codes:Array.from({length:count},(_,i)=>'SIM'+String(i+1).padStart(3,'0')),initialCash:body.initialCash??1000000,time:body.virtualTime||'2026-12-02T01:30:00.000Z',executionPolicy:body.executionPolicy,provider:body.provider});
    if(setup){
      s.accountName=setup.accountName;s.accountSetup=structuredClone(setup.configuration);
      s.accountSetup.mapping=setup.rows.map(row=>({code:row.accountCode,symbol:row.symbol}));
      if(s.source==='virtual')for(const instrument of s.instruments){const mapping=s.accountSetup.mapping.find(row=>row.code===instrument.code);instrument.name=`${mapping.symbol} · 虚拟样本`;}
      s.running=false;s.tradingEnabled=false;s.signalsEnabled=false;s.lastAction='自定义账户已创建并暂停；配置草案已保存，持仓从零开始';
      s.policyHash=paperHash({source:s.source,sourceBinding:s.sourceBinding,metadataVerified:s.metadataVerified,initialCash:s.initialCash,instruments:s.instruments,risk:s.risk,...(s.executionPolicy?{executionPolicy:s.executionPolicy}:{}),accountSetup:s.accountSetup,accountName:s.accountName});
    }
    s.createRequest=body.request_id;s.createHash=paperHash(body);atomic(path(s.id),s);atomic(index,{id:s.id});return paperExecutionView(s,{now:stamp()});
  }
  function apply(body,managed=false) {const s=load();if(!s)throw Error('请先新建独立模拟账户');if(body.action==='snapshot-batch'&&!managed||body.action==='tick'&&s.executionPolicy)throw Error('真实报价模型只接收托管采集器的数据，不能手动注入报价');const result=executePaperAction(s,body,{now:stamp()});if(!result.duplicate)atomic(path(s.id),result.state);return {...paperExecutionView(result.state,{now:stamp()}),duplicate:result.duplicate};}
  const action=body=>apply(body);
  function acceptSnapshots({account_id,batch,provider,calendar}){const s=load();if(!s||s.id!==account_id)throw Error('采集绑定账户已切换，停止向旧账户投递');return apply({action:'snapshot-batch',account_id:s.id,expected_revision:s.revision,request_id:'feed-'+randomUUID(),batch,provider,calendar},true);}
  function strategyReceipt({account_id,strategy_id,signal_id}) {
    const s=load();if(!s||s.id!==account_id)throw Error('当前账户已切换');
    if(!auditPaperExecution(s).ok)throw Error('账户核对失败，不能确认策略回执');
    const receipt=s.strategyReceipts?.find(r=>r.strategyId===strategy_id&&r.signalId===signal_id);
    if(receipt)return structuredClone(receipt);
    const orders=s.orders.filter(o=>o.strategyId===strategy_id&&o.signalId===signal_id);
    return orders.length?{strategyId:strategy_id,signalId:signal_id,legacy:true,orderIds:orders.map(o=>o.id),outcome:'submitted'}:null;
  }
  function applyStrategySignals({account_id,expected_revision,request_id,strategy_id,signal_id,intents,signal_identity_hash,signal_hash}) {
    if(!/^[A-Za-z0-9._:-]{1,120}$/.test(request_id||''))throw Error('策略批次请求编号无效');
    if(!/^[A-Za-z0-9._:-]{1,96}$/.test(strategy_id||'')||!/^[A-Za-z0-9._:-]{1,96}$/.test(signal_id||''))throw Error('策略或信号编号无效');
    if(!Array.isArray(intents)||intents.length>100)throw Error('策略委托计划无效');
    const s=load();if(!s||s.id!==account_id)throw Error('当前账户已切换');
    if(signal_identity_hash!==undefined&&(!/^[a-f0-9]{64}$/.test(signal_identity_hash)||!/^[a-f0-9]{64}$/.test(signal_hash||'')))throw Error('策略信号SHA无效');
    const receipt=s.strategyReceipts?.find(r=>r.strategyId===strategy_id&&r.signalId===signal_id);
    if(receipt){if(receipt.identityHash!==signal_identity_hash)throw Error('相同策略信号编号的内容已经变化');return {...paperExecutionView(s,{now:stamp()}),duplicate:true,accepted:receipt.orderIds.length};}
    const hash=paperHash({account_id,strategy_id,signal_id,intents,...(signal_identity_hash?{signal_identity_hash}:{} )});const prior=s.requests.find(r=>r.id===request_id);
    if(prior){if(prior.hash!==hash)throw Error('策略批次请求编号已用于不同内容');return {...paperExecutionView(s,{now:stamp()}),duplicate:true,accepted:intents.length};}
    if(s.revision!==expected_revision)throw Error('账户版本已变化，请刷新；策略批次未执行');
    if(!s.signalsEnabled)throw Error('策略信号接收未开启');
    if(s.requests.length+intents.length+1>s.risk.maxRequests)throw Error('账户请求记录容量不足，策略批次未提交');
    let working=structuredClone(s),accepted=0;
    for(const intent of intents){
      if(!intent||!/^[A-Za-z0-9._:-]{1,120}$/.test(intent.intent_id||''))throw Error('策略意图编号无效');
      const existing=working.orders.find(order=>order.intentId===intent.intent_id);
      if(existing){if(existing.strategyId!==strategy_id||existing.signalId!==signal_id||existing.code!==intent.code||existing.side!==intent.side||existing.qty!==intent.qty)throw Error('策略意图编号内容冲突');continue;}
      const result=executePaperAction(working,{account_id:working.id,expected_revision:working.revision,request_id:intent.intent_id,action:'signal',source_binding:intent.source_binding,strategy_id:strategy_id,signal_id:signal_id,code:intent.code,side:intent.side,type:intent.type,price:intent.price,qty:intent.qty,tif:intent.tif,signal_time:intent.signal_time,quote_sequence:intent.quote_sequence,intent_id:intent.intent_id,...(intent.expires_at?{expires_at:intent.expires_at}:{})},{now:stamp()});
      working=result.state;accepted++;
    }
    if(!accepted)working.revision++;
    working.requests.push({id:request_id,hash,action:'strategy-batch',revision:working.revision});
    if(signal_identity_hash){
      working.strategyReceipts??=[];
      const receipt={strategyId:strategy_id,signalId:signal_id,identityHash:signal_identity_hash,sourceHash:signal_hash,requestId:request_id,revision:working.revision,at:stamp(),outcome:accepted?'submitted':'no_change',orderIds:working.orders.filter(o=>o.strategyId===strategy_id&&o.signalId===signal_id).map(o=>o.id)};
      working.strategyReceipts.push({...receipt,checksum:paperHash(receipt)});
    }
    working.events.push({at:stamp(),time:working.clock,action:'strategy-batch',message:`已原子提交策略 ${strategy_id} 信号 ${signal_id} 的${accepted}个模拟意图`});if(working.events.length>200)working.events.shift();
    working.updatedAt=stamp();const audit=auditPaperExecution(working);if(!audit.ok)throw Error('策略批次未保存，账本核对失败：'+audit.errors.join('；'));atomic(path(working.id),working);
    return {...paperExecutionView(working,{now:stamp()}),duplicate:false,accepted};
  }
  function restore(body) {
    if(!/^[A-Za-z0-9._:-]{1,120}$/.test(body.request_id||''))throw Error('请提供恢复请求编号');
    const target=read(path(body.account_id)),prior=target?.requests?.find(r=>r.id===body.request_id);
    if(prior){if(prior.hash!==paperHash(body))throw Error('恢复请求编号内容冲突');return {...status(),duplicate:true};}
    const current=accounts();if(current.activeId!==(body.expected_id||null)||current.activeRevision!==(body.expected_revision??null))throw Error('当前账户版本已变化，请刷新');
    const s=target;if(!s||!auditPaperExecution(s).ok)throw Error('所选账户缺失或核对异常');s.running=false;s.tradingEnabled=false;s.signalsEnabled=false;s.revision++;s.updatedAt=stamp();s.requests.push({id:body.request_id,hash:paperHash(body),action:'restore',revision:s.revision});s.lastAction='已恢复账户，行情自动推进与委托接收均暂停；已有挂单和预留保留，请核对后恢复';atomic(path(s.id),s);atomic(index,{id:s.id});return paperExecutionView(s,{now:stamp()});
  }
  function exportAccount() {const s=load();if(!s)throw Error('没有可导出账户');const view=paperExecutionView(s,{now:stamp()});let peak=s.initialCash/100,maxDrawdown=0;for(const p of view.equityHistory){peak=Math.max(peak,p.total);maxDrawdown=Math.max(maxDrawdown,(peak-p.total)/peak);}return {schema:'paper.execution-report.v1',exportedAt:stamp(),account:view,maxDrawdown,drawdownWindow:'最近5000个行情事件；长于保留窗口时不是全历史回撤',createRequest:s.createRequest,requests:s.requests,signals:s.signals,note:s.executionPolicy?view.model:'纸面模拟报表；虚拟行情不是真实行情，真实数据接入后仍需独立实测。'};}
  function autoTick(){const s=load();if(s?.running&&auditPaperExecution(s).ok){try{action({account_id:s.id,expected_revision:s.revision,request_id:'auto-'+s.id+'-'+s.revision,action:'step'});}catch(error){s.running=false;s.tradingEnabled=false;s.signalsEnabled=false;s.revision++;s.lastAction='自动推进暂停：'+error.message;atomic(path(s.id),s);}}}
  // A process restart never silently resumes a previously running session.
  let startup=null;try{startup=load();}catch{/* Leave unreadable files untouched; archive list enables recovery. */}if(startup&&(startup.running||startup.tradingEnabled||startup.signalsEnabled)){startup.running=false;startup.tradingEnabled=false;startup.signalsEnabled=false;startup.revision++;startup.lastAction='服务重启后已暂停，请核对挂单及行情再恢复';atomic(path(startup.id),startup);}
  const timer=timers?setInterval(()=>{try{autoTick();}catch{/* Read-only health remains available; no guessed account repair. */}},1000):null;timer?.unref();
  const reportPath=join(projectRoot,'outputs/live-market-data/paper-simulation/selfcheck.json');
  function preview(body){const s=load();if(!s||s.id!==body.account_id||s.revision!==body.expected_revision)throw Error('账户版本变化，请刷新');const copy=structuredClone(s),order=executePaperAction(copy,{...body,action:'order'},{now:stamp()}).state;const proposed=paperExecutionView(order,{now:stamp()});return {account:paperExecutionView(s,{now:stamp()}),preview:{order:proposed.orders[0],availableCashAfter:proposed.availableCash,reservedCashAfter:proposed.reservedCash,note:'只读预检；提交及下一新行情仍会重新检查，不保证成交'}};}
  function receipt({request_id,account_id}) {if(!/^[A-Za-z0-9._:-]{1,120}$/.test(request_id||''))throw Error('请求编号无效');const ids=account_id?[account_id]:accounts().accounts.map(a=>a.id);for(const id of ids){const file=path(id);let s;try{s=read(file);}catch{continue;}const r=s?.requests?.find(r=>r.id===request_id);if(s?.createRequest===request_id||r)return {processed:true,accountId:id,revision:r?.revision||1,action:r?.action||'begin'};}return {processed:false};}
  return {status,accounts,begin,beginFromSetup,action,acceptSnapshots,applyStrategySignals,strategyReceipt,restore,preview,receipt,exportAccount,autoTick,dispose:()=>{if(timer)clearInterval(timer);},selfcheck:()=>read(reportPath)||{ok:false,message:'尚未完成本版本虚拟验收'},contract:()=>({schema:'paper.tick.v1',priceUnit:'cent',volumeUnit:'share',sourceBindingRequired:true,clockPolicy:'global nondecreasing; per-symbol sequence and source time strictly increasing',required:['source','code','sequence','sourceTime','last','bid','ask','bidSize','askSize','availableVolume','lowerLimit','upperLimit','status','phase','volumeUnit'],note:'availableVolume须为本事件可消费的股数，不得将累计成交量或重复快照量当作新增流量。实际源时钟/证券状态/单位仍需接入实测。',brokerExecutionAllowed:false})};
}
