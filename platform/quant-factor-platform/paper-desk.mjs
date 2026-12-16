import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync,readdirSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {newPaperExecution,newEmptyPaperExecution,executePaperAction,paperExecutionView,auditPaperExecution,paperHash,paperPolicyHash,paperDay,openPaperOrders} from './paper-execution.mjs';
import {analyzePaperAccountSetup} from './paper-account-setup.mjs';
const uuid=id=>typeof id==='string'&&/^[0-9a-f-]{36}$/.test(id);
// The optional namespaces are server choices. Never interpolate a client-supplied path.
export function paperDeskRoot(projectRoot, namespace) {
  const root=join(projectRoot,'outputs/live-market-data');
  if(namespace===undefined)return root;
  if(!['strategy','ai'].includes(namespace))throw Error('独立模拟盘账户类型无效');
  return join(root,'paper-'+namespace);
}
export function createPaperDesk({projectRoot,now=()=>new Date(),timers=true,storageDirectory,namespace}={}) {
  if(namespace!==undefined&&storageDirectory!==undefined)throw Error('独立模拟盘不能覆盖账户存储目录');
  const root=paperDeskRoot(projectRoot,namespace);
  const dir=storageDirectory||join(root,'paper-desk'),index=join(dir,'active.json');
  const read=file=>existsSync(file)?JSON.parse(readFileSync(file,'utf8')):null;
  const atomic=(file,data)=>{mkdirSync(dirname(file),{recursive:true});const tmp=file+'.'+randomUUID()+'.tmp';writeFileSync(tmp,JSON.stringify(data,null,2));renameSync(tmp,file);};
  const path=id=>{if(!uuid(id))throw Error('账户编号无效');return join(dir,id+'.json');};
  const load=()=>{const active=read(index);if(!active)return null;const s=read(path(active.id));if(!s||s.id!==active.id)throw Error('当前账户文件缺失，请从历史账户恢复');return s;};
  const stamp=()=>now().toISOString();
  const status=()=>paperExecutionView(load(),{now:stamp()});
  // The recycle bin stores references, never edits or relocates a ledger.
  const binFile=join(dir,'recycle.json');
  const bin=()=>read(binFile)||{revision:0,deleted:{},receipts:[]};
  function manage(body){
    const {request_id,action,account_id:id,target_revision,bin_revision}=body;
    if(!uuid(id)||!['recycle','recover'].includes(action)||!/^[-A-Za-z0-9._:]{1,120}$/.test(request_id||''))throw Error('账户操作或请求编号无效');
    const registry=bin(),hash=paperHash(body),prior=registry.receipts.find(r=>r.id===request_id);
    if(prior){
      if(prior.hash!==hash)throw Error('账户操作请求编号冲突');
      return {...accounts(),duplicate:true};
    }
    const list=accounts();
    if(list.indexProblem||list.activeId===id)throw Error('请先切换到其他账户，当前账户无法删除');
    if(list.activeId!==(body.expected_id??null)||bin_revision!==registry.revision)throw Error('账户列表已更新，请刷新后重试');
    const target=read(path(id));
    if(!target||target.id!==id||target.revision!==target_revision||!auditPaperExecution(target).ok)
      throw Error('所选账户版本已变化或账本异常，请重新核对');
    if(action==='recycle'){
      if(registry.deleted[id])throw Error('账户已在回收站');
      if(openPaperOrders(target).length)throw Error('该账户有未完成委托，请先切换后处理');
      registry.deleted[id]=stamp();
    }else{
      if(!registry.deleted[id])throw Error('账户已在保存列表');
      if(list.accounts.length>=100)throw Error('账户已满，请先移出闲置账户');
      delete registry.deleted[id];
    }
    registry.revision++;
    registry.receipts=[{id:request_id,action,accountId:id,at:stamp(),hash},...registry.receipts].slice(0,300);
    atomic(binFile,registry);
    return accounts();
  }
  function accounts() {
    const files=existsSync(dir)?readdirSync(dir).filter(name=>/^[0-9a-f-]{36}\.json$/.test(name)):[];
    let activeId=null,indexProblem=null;try{activeId=read(index)?.id||null;if(activeId&&!uuid(activeId))throw Error('invalid');}catch{activeId=null;indexProblem='当前账户索引异常，可恢复已保存的健康账户';}let activeRevision=null;try{if(uuid(activeId))activeRevision=read(path(activeId))?.revision??null;}catch{}
    const registry=bin(),saved=[],deleted=[];
    for(const file of files){
      const id=file.slice(0,-5),deletedAt=registry.deleted[id]||null;
      let row;
      try{
        const s=read(join(dir,file));
        if(s.id!==id)throw Error('账户编号不一致');
        row={id,accountName:s.accountName||null,strategyId:s.accountSetup?.strategyId||s.signals?.[0]?.strategyId||s.strategyReceipts?.[0]?.strategyId||
            (namespace&&s.source==='virtual'?'offline_equal_weight':null),
          strategyVersion:s.accountSetup?.strategyVersion||null,source:s.source,codes:s.instruments.map(i=>i.code),
          initialCash:s.initialCash/100,holdings:Object.values(s.positions).filter(p=>p.qty>0).length,
          trades:s.trades.length,openOrders:openPaperOrders(s).length,createdAt:s.createdAt,
          revision:s.revision,updatedAt:s.updatedAt,integrity:auditPaperExecution(s)};
      }catch{row={id,integrity:{ok:false,errors:['文件不可读或编号不一致']}};}
      if(deletedAt)deleted.push({...row,deletedAt});else saved.push(row);
    }
    return {activeId,activeRevision,indexProblem,binRevision:registry.revision,
      accounts:saved.sort((a,b)=>String(b.updatedAt||'').localeCompare(String(a.updatedAt||''))),
      deleted:deleted.sort((a,b)=>b.deletedAt.localeCompare(a.deletedAt))};
  }
  function checkStrategy(s,id){
    const bound=s.accountSetup?.strategyId||(namespace&&s.source==='virtual'?'offline_equal_weight':null)||
      s.signals?.[0]?.strategyId||s.strategyReceipts?.[0]?.strategyId;
    if(bound&&bound!==id)throw Error('账户已绑定其他策略，请为新策略创建独立账户');
  }
  function begin(body) {
    return beginAccount(body);
  }
  function beginFromSetup(body,setup) {return beginAccount({...body,source:setup.mode,count:setup.count,codes:setup.mode==='external'?setup.codes:undefined,initialCash:setup.initialCash,executionPolicy:setup.mode==='external'?'snapshot-delta-paper.v1':undefined,provider:setup.provider,virtualTime:setup.mode==='external'?stamp():undefined},setup);}
  // source is a server-side paperExecutionView. Copy the verified strategy binding,
  // never its balances, quote baseline, fills or execution permissions.
  function beginConfigured({request_id,expected_id,expected_revision,initial_cash,account_name},source) {
    if(!namespace)throw Error('复制配置仅适用于独立模拟盘');
    if(!source?.available||!source.integrity?.ok||!uuid(source.id))throw Error('来源账户缺失或账本核对失败');
    const config=source.accountSetup;
    const provider=['sina','tencent'].find(p=>source.sourceBinding==='external.public-snapshot.'+p+'.v1');
    if(source.source!=='external'||source.executionPolicy!=='snapshot-delta-paper.v1'||!provider||!config?.strategyId)
      throw Error('请先选择已绑定策略的外部双源报价模拟账户');
    const codes=source.quotes.map(q=>q.code);
    if(config.targets.length!==codes.length||config.targets.some((target,i)=>target.symbol!==codes[i]))
      throw Error('来源账户的策略股票池与行情绑定不一致');
    const fallback=((namespace==='ai'?'AI':'策略')+' · '+(source.accountName||config.strategyId)).slice(0,40);
    const accountName=account_name??fallback;
    if(typeof accountName!=='string'||!accountName.trim()||accountName.length>40||/[\x00-\x1f]/.test(accountName))
      throw Error('账户名称需为1—40个可显示字符');
    const configuration={...config,namespace,sourceAccountId:source.id};
    return beginAccount({
      request_id,expected_id,expected_revision,source:'external',executionPolicy:source.executionPolicy,
      provider,codes,count:codes.length,initialCash:initial_cash??source.initialCash,
      accountName:accountName.trim(),configurationHash:paperHash(configuration)
    },{accountName:accountName.trim(),configuration,rows:codes.map(code=>({accountCode:code,symbol:code}))});
  }
  // Server-only strategy identity. No user-supplied symbols, signal or permissions are copied.
  function beginDynamic({request_id,expected_id,expected_revision,initial_cash=1000000,account_name,
    strategy_id,strategy_version,provider='sina',source_kind}){
    if(!namespace)throw Error('动态配置仅适用于独立模拟账户');
    if(!['sina','tencent'].includes(provider))throw Error('双源报价提供方无效');
    if(!['platform','market-screen'].includes(source_kind)||typeof strategy_id!=='string'||!/^[A-Za-z0-9._:-]{1,96}$/.test(strategy_id)||
      typeof strategy_version!=='string'||!strategy_version.trim()||strategy_version.length>120)throw Error('动态策略身份或版本无效');
    const label=account_name??((namespace==='ai'?'AI':'策略')+' · '+strategy_id).slice(0,40);
    if(typeof label!=='string'||!label.trim()||label.length>40||/[\x00-\x1f]/.test(label))throw Error('账户名称需为1—40个可显示字符');
    const accountName=label.trim();
    const configuration={schema:'paper.account-setup.v1',dynamic:true,namespace,sourceKind:source_kind,
      strategyId:strategy_id,strategyVersion:strategy_version,sourceHash:null,action:null,signalId:null,
      signalDate:null,signalIdentityHash:null,expiresAt:null,targets:[],originalTargets:[],allocationScale:1,retired:{}};
    return beginAccount({request_id,expected_id,expected_revision,accountName,initialCash:initial_cash,provider,
      configurationHash:paperHash(configuration)}, {accountName,configuration,rows:[]});
  }
  // Install only a validated, current server signal. The quotes subscription follows the new targets,
  // but a removed symbol stays subscribed until its holdings and pending orders have both cleared.
  function syncUniverse({account_id,expected_revision,request_id,signal}){
    if(!namespace)throw Error('动态股票池仅适用于独立模拟账户');
    if(typeof request_id!=='string'||!/^[A-Za-z0-9._:-]{1,120}$/.test(request_id))throw Error('股票池请求编号无效');
    const s=load(),p=s?.accountSetup,at=stamp();
    if(!s||s.id!==account_id)throw Error('当前账户已切换');
    if(!p?.dynamic||p.namespace!==namespace)throw Error('仅允许动态账户同步股票池');
    if(!auditPaperExecution(s).ok||s.halted)throw Error('账户核对失败或风控暂停');
    if(!signal||signal.schema_version!=='signal.v1'||signal.strategy_id!==p.strategyId||signal.strategy_version!==p.strategyVersion||
      typeof signal.signal_id!=='string'||!/^[A-Za-z0-9._:-]{1,96}$/.test(signal.signal_id))throw Error('策略身份、版本或信号编号不匹配');
    if(signal.action!=='TARGET_PORTFOLIO'||!['ready_controlled_paper_watch','ready_local_paper_watch'].includes(signal.gate_status))
      throw Error('仅记录或未准入信号不能修改动态账户');
    const today=paperDay(at),start=Date.parse(signal.effective_at),end=Date.parse(signal.expires_at);
    if(!(start<=Date.parse(at)&&Date.parse(at)<end)||signal.signal_date!==today||paperDay(start)!==today||paperDay(end)!==today||today<s.day)
      throw Error('请等待当日生效且未过期的策略信号');
    const {generated_at,...stable}=signal,identityHash=paperHash(stable);
    const hash=paperHash({account_id,expected_revision,request_id,identityHash});
    const prior=s.requests.find(r=>r.id===request_id);
    if(prior){
      if(prior.hash!==hash)throw Error('股票池请求编号冲突');
      return {...paperExecutionView(s,{now:at}),duplicate:true};
    }
    if(s.revision!==expected_revision)throw Error('账户版本已变化，请刷新');
    const previous=s.requests.find(r=>r.action==='sync-universe'&&r.signalId===signal.signal_id);
    if(previous&&previous.identityHash!==identityHash)throw Error('同编号信号的内容发生变化，已停止执行');
    if(previous&&p.signalId!==signal.signal_id)throw Error('信号已被更新，不能恢复旧股票池');
    const analysis=analyzePaperAccountSetup({mode:'external',allocation_scale:1,initial_cash:s.initialCash/100},{signal,now:new Date(at)});
    const rows=analysis.configuration.targets;
    if(rows.some(row=>typeof row.symbol!=='string')||!rows.some(row=>(row.target_quantity??row.target_weight)>0))
      throw Error('目标组合缺少有效股票，保留原持仓与股票池');
    const cashWeight=signal.cash_target_weight??0;
    if(!['number','string'].includes(typeof cashWeight)||!String(cashWeight).trim()||!Number.isFinite(Number(cashWeight))||
      Number(cashWeight)<0||analysis.targetWeight+Number(cashWeight)>1+1e-9)throw Error('目标组合与现金权重无效');
    const codes=new Set(rows.map(r=>r.symbol));
    for(const [code,pos] of Object.entries(s.positions))if(pos.qty)codes.add(code);
    for(const order of openPaperOrders(s))codes.add(order.code);
    if(p.signalIdentityHash===identityHash&&s.instruments.length===codes.size&&s.instruments.every(i=>codes.has(i.code)))
      return {...paperExecutionView(s,{now:at}),duplicate:true};
    if(s.requests.length>=s.risk.maxRequests)throw Error('请求记录已达上限，不能更新股票池');
    const previousPolicyHash=s.policyHash;
    const old=new Map(s.instruments.map(i=>[i.code,i]));
    for(const code of old.keys())if(!codes.has(code)){
      const q=s.quotes[code];
      if(q)p.retired[code]={sourceTime:q.sourceTime,sequence:q.sequence};
      delete s.quotes[code];
      delete s.positions[code];
    }
    s.instruments=Array.from(codes,code=>{
      s.positions[code]??={qty:0,cost:0,lots:[]};
      return old.get(code)??{code,name:code,lot:100,tick:1};
    });
    // Invalidate any earlier acceptance mask. A new selection always needs a fresh quote batch.
    s.lastSnapshot=null;
    Object.assign(p,{signalId:signal.signal_id,signalDate:signal.signal_date,action:signal.action,
      sourceHash:paperHash(signal),signalIdentityHash:identityHash,expiresAt:signal.expires_at,
      screenId:signal.metadata?.screen_id??null,selectionDate:signal.metadata?.selection_date??null,
      priceBasis:signal.metadata?.price_basis??null,targets:rows,originalTargets:structuredClone(rows),
      mapping:rows.map(({symbol})=>({symbol,code:symbol}))});
    s.policyHash=paperPolicyHash(s);
    s.updatedAt=at;
    s.revision++;
    const receipt={id:request_id,hash,action:'sync-universe',revision:s.revision,previousPolicyHash,policyHash:s.policyHash,
      identityHash,signalId:signal.signal_id,sourceHash:p.sourceHash,at};
    s.requests.push({...receipt,checksum:paperHash(receipt)});
    s.lastAction='动态组合 '+rows.length+' 只，另跟踪持仓或未结委托 '+(codes.size-rows.length)+' 只';
    s.events.push({at,time:s.clock,action:receipt.action,message:s.lastAction});
    if(s.events.length>200)s.events.shift();
    const audit=auditPaperExecution(s);
    if(!audit.ok)throw Error('股票池未保存，账本核对失败：'+audit.errors.join('；'));
    atomic(join(root,'universe-evidence',s.id,p.sourceHash+'.json'),signal);
    atomic(path(s.id),s);
    return paperExecutionView(s,{now:at});
  }
  function beginAccount(body,setup) {
    if(!/^[A-Za-z0-9._:-]{1,120}$/.test(body.request_id||''))throw Error('请提供新建请求编号');
    const list=accounts();
    for(const summary of [...list.accounts,...list.deleted]){let stored;try{stored=read(path(summary.id));}catch{continue;}if(stored?.createRequest===body.request_id){if(stored.createHash!==paperHash(body))throw Error('新建请求编号内容冲突');if(list.activeId!==stored.id)throw Error('该新建请求已成功，但当前账户已切换；请从账户列表查看');return {...paperExecutionView(stored,{now:stamp()}),duplicate:true};}}
    if(list.indexProblem)throw Error('请先恢复健康账户再新建');
    if((body.expected_id||null)!==list.activeId||(body.expected_revision??null)!==list.activeRevision)throw Error('账户已变化，请刷新后新建');
    if(list.accounts.length>=100)throw Error('本模块已达100个账户，请先导出归档');
    const count=body.count??3;if(!Number.isInteger(count)||count<1||count>50)throw Error('虚拟股票数需为1—50');
    const s=setup?.configuration?.dynamic&&namespace
      ?newEmptyPaperExecution({provider:body.provider,initialCash:body.initialCash,time:stamp()})
      :newPaperExecution({source:body.source||'virtual',codes:body.source==='external'?body.codes:Array.from({length:count},(_,i)=>'SIM'+String(i+1).padStart(3,'0')),initialCash:body.initialCash??1000000,time:body.virtualTime||(namespace&&setup?stamp():'2026-12-02T01:30:00.000Z'),executionPolicy:body.executionPolicy,provider:body.provider});
    if(setup){
      s.accountName=setup.accountName;s.accountSetup=structuredClone(setup.configuration);
      s.accountSetup.mapping=setup.rows.map(row=>({code:row.accountCode,symbol:row.symbol}));
      if(s.source==='virtual')for(const instrument of s.instruments){const mapping=s.accountSetup.mapping.find(row=>row.code===instrument.code);instrument.name=`${mapping.symbol} · 虚拟样本`;}
      s.running=false;s.tradingEnabled=false;s.signalsEnabled=false;s.lastAction='自定义账户已创建并暂停；配置草案已保存，持仓从零开始';
      s.policyHash=paperPolicyHash(s);
    }
    if(!setup&&body.accountName!=null){
      if(typeof body.accountName!=='string'||!body.accountName.trim()||body.accountName.length>40||/[\x00-\x1f]/.test(body.accountName))
        throw Error('账户名称需为1—40个可显示字符');
      s.accountName=body.accountName.trim();
    }
    s.createRequest=body.request_id;s.createHash=paperHash(body);atomic(path(s.id),s);atomic(index,{id:s.id});return paperExecutionView(s,{now:stamp()});
  }
  function apply(body,managed=false) {
    const s=load();
    if(!s)throw Error('请先新建独立模拟账户');
    if(body.action==='snapshot-batch'&&!managed||body.action==='tick'&&s.executionPolicy)
      throw Error('真实报价模型只接收托管采集器的数据，不能手动注入报价');
    if(s.accountSetup?.dynamic&&['order','signal','amend'].includes(body.action))throw Error('动态账户只允许服务端核验的策略批次');
    if(namespace&&body.action==='signal'&&s.accountSetup?.action==='RECORD_ONLY')throw Error('来源策略仅记录信号');
    if(body.action==='signal')checkStrategy(s,body.strategy_id);
    const result=executePaperAction(s,body,{now:stamp()});
    if(!result.duplicate){
      if(namespace&&managed){
        // Save per-fill evidence first. A failed evidence write cannot commit an unaudited fill.
        for(const trade of result.state.trades.slice(s.trades.length)){
          const evidence={schema:'paper.snapshot-fill.v1',namespace,accountId:s.id,revision:result.state.revision,
            trade,batch:body.batch,provider:trade.quoteSource||body.provider,quoteMode:body.quoteMode,brokerExecutionAllowed:false};
          atomic(join(root,'trade-evidence',trade.id+'.json'),evidence);
        }
      }
      atomic(path(s.id),result.state);
    }
    return {...paperExecutionView(result.state,{now:stamp()}),duplicate:result.duplicate};
  }
  const action=body=>apply(body);
  function acceptSnapshots({account_id,batch,provider,calendar,quoteMode='dual'}){
    const s=load();
    if(!s||s.id!==account_id)throw Error('采集绑定账户已切换，停止向旧账户投递');
    if(quoteMode==='tencent-only'&&(!namespace||!s.accountSetup?.dynamic||s.accountSetup.namespace!==namespace))
      throw Error('腾讯单源仅用于动态模拟账户');
    if(namespace){
      const codes=s.instruments.map(row=>row.code);
      batch={...batch,codes,providers:batch.providers.filter(p=>quoteMode!=='tencent-only'||p.provider==='tencent').map(feed=>({...feed,
        data:(feed.data||[]).filter(quote=>codes.includes(quote.code))}))};
    }
    return apply({action:'snapshot-batch',account_id:s.id,expected_revision:s.revision,request_id:'feed-'+randomUUID(),batch,provider,calendar,quoteMode},true);
  }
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
    checkStrategy(s,strategy_id);
    if(namespace&&s.accountSetup?.action==='RECORD_ONLY')throw Error('来源策略仅记录信号');
    if(signal_identity_hash!==undefined&&(!/^[a-f0-9]{64}$/.test(signal_identity_hash)||!/^[a-f0-9]{64}$/.test(signal_hash||'')))throw Error('策略信号SHA无效');
    const receipt=s.strategyReceipts?.find(r=>r.strategyId===strategy_id&&r.signalId===signal_id);
    if(receipt){if(receipt.identityHash!==signal_identity_hash)throw Error('相同策略信号编号的内容已经变化');return {...paperExecutionView(s,{now:stamp()}),duplicate:true,accepted:receipt.orderIds.length};}
    const hash=paperHash({account_id,strategy_id,signal_id,intents,...(signal_identity_hash?{signal_identity_hash}:{} )});const prior=s.requests.find(r=>r.id===request_id);
    if(prior){if(prior.hash!==hash)throw Error('策略批次请求编号已用于不同内容');return {...paperExecutionView(s,{now:stamp()}),duplicate:true,accepted:intents.length};}
    if(s.revision!==expected_revision)throw Error('账户版本已变化，请刷新；策略批次未执行');
    if(!s.signalsEnabled)throw Error('策略信号接收未开启');
    if(s.accountSetup?.dynamic){
      const p=s.accountSetup;
      if(!namespace||p.namespace!==namespace||p.action!=='TARGET_PORTFOLIO'||p.strategyId!==strategy_id||
        !signal_identity_hash||p.signalIdentityHash!==signal_identity_hash||p.signalDate!==paperDay(stamp())||
        Date.parse(p.expiresAt)<=Date.parse(stamp()))throw Error('策略信号与当前动态股票池不匹配或已过期');
      const snapshot=s.lastSnapshot;
      if(snapshot?.phase!=='continuous'||snapshot.rejected?.length||!s.instruments.every(i=>snapshot.acceptedCodes.includes(i.code)))
        throw Error('动态组合尚未收到同一批次完整的有效报价');
      for(const intent of intents){
        if(intent?.expires_at!==p.expiresAt)throw Error('委托有效期与策略不符');
        if(intent.side==='buy'&&!p.targets.some(row=>row.symbol===intent.code&&(row.target_quantity??row.target_weight)>0))
          throw Error('不能买入动态组合外股票');
      }
    }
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
    if(bin().deleted[body.account_id])throw Error('请先从回收站还原此账户');
    const target=read(path(body.account_id)),prior=target?.requests?.find(r=>r.id===body.request_id);
    if(prior){if(prior.hash!==paperHash(body))throw Error('恢复请求编号内容冲突');return {...status(),duplicate:true};}
    const current=accounts();if(current.activeId!==(body.expected_id||null)||current.activeRevision!==(body.expected_revision??null))throw Error('当前账户版本已变化，请刷新');
    if(body.target_revision!==undefined&&target?.revision!==body.target_revision)throw Error('所选账户版本已更新，请刷新');
    const s=target;if(!s||s.id!==body.account_id||!auditPaperExecution(s).ok)throw Error('所选账户缺失或核对异常');s.running=false;s.tradingEnabled=false;s.signalsEnabled=false;s.revision++;s.updatedAt=stamp();s.requests.push({id:body.request_id,hash:paperHash(body),action:'restore',revision:s.revision});s.lastAction='已恢复账户，行情自动推进与委托接收均暂停；已有挂单和预留保留，请核对后恢复';atomic(path(s.id),s);atomic(index,{id:s.id});return paperExecutionView(s,{now:stamp()});
  }
  function exportAccount() {const s=load();if(!s)throw Error('没有可导出账户');const view=paperExecutionView(s,{now:stamp()});let peak=s.initialCash/100,maxDrawdown=0;for(const p of view.equityHistory){peak=Math.max(peak,p.total);maxDrawdown=Math.max(maxDrawdown,(peak-p.total)/peak);}return {schema:'paper.execution-report.v1',exportedAt:stamp(),account:view,maxDrawdown,drawdownWindow:'最近5000个行情事件；长于保留窗口时不是全历史回撤',createRequest:s.createRequest,requests:s.requests,signals:s.signals,note:s.executionPolicy?view.model:'纸面模拟报表；虚拟行情不是真实行情，真实数据接入后仍需独立实测。'};}
  function autoTick(){const s=load();if(s?.running&&auditPaperExecution(s).ok){try{action({account_id:s.id,expected_revision:s.revision,request_id:'auto-'+s.id+'-'+s.revision,action:'step'});}catch(error){s.running=false;s.tradingEnabled=false;s.signalsEnabled=false;s.revision++;s.lastAction='自动推进暂停：'+error.message;atomic(path(s.id),s);}}}
  // A process restart never silently resumes a previously running session.
  let startup=null;try{startup=load();}catch{/* Leave unreadable files untouched; archive list enables recovery. */}if(startup&&(startup.running||startup.tradingEnabled||startup.signalsEnabled)){startup.running=false;startup.tradingEnabled=false;startup.signalsEnabled=false;startup.revision++;startup.lastAction='服务重启后已暂停，请核对挂单及行情再恢复';atomic(path(startup.id),startup);}
  const timer=timers?setInterval(()=>{try{autoTick();}catch{/* Read-only health remains available; no guessed account repair. */}},1000):null;timer?.unref();
  const reportPath=join(root,'paper-simulation/selfcheck.json');
  function preview(body){const s=load();if(!s||s.id!==body.account_id||s.revision!==body.expected_revision)throw Error('账户版本变化，请刷新');const copy=structuredClone(s),order=executePaperAction(copy,{...body,action:'order'},{now:stamp()}).state;const proposed=paperExecutionView(order,{now:stamp()});return {account:paperExecutionView(s,{now:stamp()}),preview:{order:proposed.orders[0],availableCashAfter:proposed.availableCash,reservedCashAfter:proposed.reservedCash,note:'只读预检；提交及下一新行情仍会重新检查，不保证成交'}};}
  function receipt({request_id,account_id}) {if(!/^[A-Za-z0-9._:-]{1,120}$/.test(request_id||''))throw Error('请求编号无效');const recent=bin().receipts.find(r=>r.id===request_id&&(!account_id||r.accountId===account_id));
    if(recent)return {processed:true,accountId:recent.accountId,action:recent.action};
    const ids=account_id?[account_id]:accounts().accounts.map(a=>a.id);for(const id of ids){const file=path(id);let s;try{s=read(file);}catch{continue;}const r=s?.requests?.find(r=>r.id===request_id);if(s?.createRequest===request_id||r)return {processed:true,accountId:id,revision:r?.revision||1,action:r?.action||'begin'};}return {processed:false};}
  return {status,accounts,manage,begin,beginFromSetup,beginConfigured,beginDynamic,syncUniverse,action,acceptSnapshots,applyStrategySignals,strategyReceipt,restore,preview,receipt,exportAccount,autoTick,dispose:()=>{if(timer)clearInterval(timer);},selfcheck:()=>read(reportPath)||{ok:false,message:'尚未完成本版本虚拟验收'},contract:()=>({schema:'paper.tick.v1',priceUnit:'cent',volumeUnit:'share',sourceBindingRequired:true,clockPolicy:'global nondecreasing; per-symbol sequence and source time strictly increasing',required:['source','code','sequence','sourceTime','last','bid','ask','bidSize','askSize','availableVolume','lowerLimit','upperLimit','status','phase','volumeUnit'],note:'availableVolume须为本事件可消费的股数，不得将累计成交量或重复快照量当作新增流量。实际源时钟/证券状态/单位仍需接入实测。',brokerExecutionAllowed:false})};
}
