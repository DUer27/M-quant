import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const PAPER_POLICY = 'snapshot-delta-paper.v1';
const strategyPattern = /^[A-Za-z0-9._:-]{1,96}$/;
const openOrder = order => ['待成交', '部分成交'].includes(order?.status);
const day = value => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date(value));
const clone = value => structuredClone(value);
const stable = value => Array.isArray(value)
  ? value.map(stable)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]))
    : value;
const digest = value => createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
const safeNumber = value => typeof value === 'number' && Number.isFinite(value);
const integer = (value, min = 0) => Number.isSafeInteger(value) && value >= min;
const codeOk = code => typeof code === 'string' && /^(00|30|60)\d{4}$/.test(code);

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
}

function atomic(path, value) {
  mkdirSync(join(path, '..'), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2));
  renameSync(temp, path);
}

function validateSignal(signal, strategyId, account, now, {checkPool = true} = {}) {
  if (!signal || signal.schema_version !== 'signal.v1') throw Error('策略未返回 signal.v1');
  if (!strategyPattern.test(signal.signal_id || '') || signal.strategy_id !== strategyId) throw Error('策略信号编号或策略身份无效');
  if (!['TARGET_PORTFOLIO', 'RECORD_ONLY'].includes(signal.action)) throw Error('策略信号动作无效');
  if(signal.action==='TARGET_PORTFOLIO'&&!['ready_controlled_paper_watch','ready_local_paper_watch'].includes(signal.gate_status))throw Error('策略准入状态尚未允许模拟交易');
  if (!Array.isArray(signal.portfolio) || signal.portfolio.length > 50) throw Error('策略目标组合无效');
  if(typeof signal.strategy_version!=='string'||!signal.strategy_version.trim())throw Error('策略版本缺失');
  if(account.accountSetup&&account.accountSetup.strategyVersion!==signal.strategy_version)throw Error('策略版本已变化，请重新分析并绑定账户');
  const effective = Date.parse(signal.effective_at || '');
  const expires = signal.expires_at == null ? null : Date.parse(signal.expires_at);
  const nowMs = Date.parse(now);
  if (!Number.isFinite(effective) || !Number.isFinite(nowMs)) throw Error('策略信号有效时间无效');
  if (signal.action === 'TARGET_PORTFOLIO' && (!Number.isFinite(expires) || effective > nowMs || expires <= nowMs)) throw Error('策略信号尚未生效或已经过期');
  if (signal.action === 'TARGET_PORTFOLIO' && (day(signal.effective_at) !== day(now)||signal.signal_date!==day(now))) throw Error('策略信号日期不是当前交易日');
  const seen = new Set();
  let weight = 0;
  for (const item of signal.portfolio) {
    if (!codeOk(item?.symbol) || seen.has(item.symbol) || item.asset_type&&item.asset_type!=='stock' || checkPool&&!account.quotes.some(q => q.code === item.symbol)) throw Error(`策略标的 ${item?.symbol || ''} 不在当前账户股票池或资产未适配`);
    seen.add(item.symbol);
    const w = Number(item.target_weight);
    if (!['number','string'].includes(typeof item.target_weight)||String(item.target_weight).trim()===''||!safeNumber(w) || w < 0 || w > 1) throw Error(`策略标的 ${item.symbol} 目标权重无效`);
    weight += w;
    if (item.target_quantity != null && (!integer(item.target_quantity, 0) || item.target_quantity % 100 !== 0)) throw Error(`策略标的 ${item.symbol} 目标数量不是整手`);
  }
  if (weight > 1 + 1e-9) throw Error('策略目标权重总和超过100%');
  return { ...signal, portfolio: signal.portfolio.map(item => ({ ...item, target_weight: Number(item.target_weight) })) };
}

const signalIdentity=signal=>digest({strategy:signal.strategy_id,version:signal.strategy_version,id:signal.signal_id,date:signal.signal_date,effective:signal.effective_at,expires:signal.expires_at,action:signal.action,gate:signal.gate_status,portfolio:signal.portfolio});

function accountSignal(signal,account){
  const profile=account.accountSetup;if(!profile||!signal||!Array.isArray(signal.portfolio))return signal;
  if(signal.strategy_id!==profile.strategyId||signal.strategy_version!==profile.strategyVersion)throw Error('策略身份或版本已变化，请重新分析绑定');
  if(signal.portfolio.some(row=>!profile.originalTargets.some(target=>target.symbol===row.symbol)))throw Error('策略股票池已变化，请重新分析并绑定账户');
  const rows=signal.portfolio.filter(row=>profile.targets.some(t=>t.symbol===row.symbol)).map(row=>{
    const configured=profile.targets.find(t=>t.symbol===row.symbol),original=profile.originalTargets.find(t=>t.symbol===row.symbol);
    const weight=original&&Math.abs(configured.target_weight-original.target_weight)>1e-9?configured.target_weight:row.target_weight;
    return {...row,target_weight:Number(weight)*(profile.allocationScale??1),target_quantity:configured.target_quantity!==original?.target_quantity?configured.target_quantity:row.target_quantity};
  });
  return {...signal,portfolio:rows};
}

function makeIntentId({ accountId, signalId, code, side, quantity, targetQuantity }) {
  return `pi-${digest({ accountId, signalId, code, side, quantity, targetQuantity }).slice(0, 48)}`;
}

export function createPaperIntradayTrader({
  projectRoot,
  desk,
  marketCenter,
  signalProvider,
  now = () => new Date(),
  minSignalIntervalMs = 30000,
} = {}) {
  if (!desk || !marketCenter || typeof signalProvider !== 'function') throw Error('盘中执行器缺少账户、行情中心或策略信号提供器');
  const dir = join(projectRoot, 'outputs/live-market-data/paper-intraday');
  const statePath = join(dir, 'controller.json');
  const evidenceDir = join(dir, 'evidence');
  mkdirSync(evidenceDir, { recursive: true });
  let saved = null;
  let storageProblem=null;
  try { if (existsSync(statePath)){saved = readJson(statePath);if(saved?.schema!=='paper.intraday-controller.v1')throw Error('schema');} } catch {storageProblem='盘中控制文件损坏，已保留原文件并阻断自动执行';saved=null;}
  let state = {
    schema: 'paper.intraday-controller.v1',
    enabled: false,
    running: false,
    accountId: saved?.accountId || null,
    strategyId: saved?.strategyId || null,
    provider: saved?.provider || null,
    codes: Array.isArray(saved?.codes) ? saved.codes : [],
    minSignalIntervalMs: Number.isInteger(saved?.minSignalIntervalMs) ? saved.minSignalIntervalMs : minSignalIntervalMs,
    lastDecisionAt: saved?.lastDecisionAt || null,
    lastSignalId: saved?.lastSignalId || null,
    lastEvent: saved?.lastEvent || null,
    lastPlan: saved?.lastPlan || null,
    lastError: storageProblem||saved?.lastError || null,
    consumedSignals: Array.isArray(saved?.consumedSignals) ? saved.consumedSignals.slice(-500) : [],
    revision: Number.isInteger(saved?.revision) ? saved.revision + 1 : 1,
    notice: saved?.running ? '服务重启后盘中策略执行已暂停，请核对账户和行情后重新开启' : '盘中策略执行未开启',
    brokerExecutionAllowed: false,
    storageProblem,
  };
  let unsubscribe = null;
  let disposed = false;
  let generation = 0;

  const stamp = () => now().toISOString();
  const save = () => {if(!storageProblem)atomic(statePath, state);};
  const account = () => desk.status();
  const status = () => {
    let current = null;
    try { current = account(); } catch (error) { state.lastError = error.message; }
    return {
      ...clone(state),
      active: Boolean(unsubscribe),
      account: current ? {
        id: current.id,
        revision: current.revision,
        source: current.source,
        sourceBinding: current.sourceBinding,
        executionPolicy: current.executionPolicy,
        tradingEnabled: current.tradingEnabled,
        signalsEnabled: current.signalsEnabled,
        halted: current.halted,
        integrity: current.integrity,
      } : { available: false },
      center: (() => { try { return marketCenter.status(); } catch { return null; } })(),
    };
  };

  function guard(body, { requireExpectedRevision = true } = {}) {
    if(storageProblem)throw Error(storageProblem);
    if(disposed)throw Error('盘中执行器已关闭');
    if(body?.min_signal_interval_ms!==undefined&&(!Number.isInteger(body.min_signal_interval_ms)||body.min_signal_interval_ms<5000||body.min_signal_interval_ms>3600000))throw Error('最小决策间隔需为5—3600秒');
    const current = account();
    if (!current?.available || !current.integrity?.ok) throw Error('当前模拟账户不存在或账本核对失败');
    if (current.source !== 'external' || current.executionPolicy !== PAPER_POLICY || !['sina', 'tencent'].some(provider => current.sourceBinding === `external.public-snapshot.${provider}.v1`)) throw Error('盘中自动执行只支持严格外部报价纸面账户');
    if (body?.account_id !== current.id) throw Error('当前账户已切换');
    if (requireExpectedRevision && body?.expected_revision !== current.revision) throw Error('账户版本已变化，请刷新后重新开启');
    if (!strategyPattern.test(body?.strategy_id || '')) throw Error('策略编号无效');
    if(current.accountSetup){
      if(current.accountSetup.strategyId!==body.strategy_id)throw Error('自定义账户已绑定其他策略，请新建对应账户');
      if(!['platform','market-screen'].includes(current.accountSetup.sourceKind))throw Error('导入JSON用于账户配置；自动执行需从平台策略或市场筛选结果创建绑定账户');
      if(current.accountSetup.targets.some(row=>!current.accountSetup.originalTargets.some(source=>source.symbol===row.symbol)))throw Error('账户增加了原策略未选中的股票，仅可手动模拟');
    }
    const provider = body.provider || current.sourceBinding.split('.')[2];
    if (!['sina', 'tencent'].includes(provider) || current.sourceBinding !== `external.public-snapshot.${provider}.v1`) throw Error('策略执行来源与账户报价来源不匹配');
    return { current, provider };
  }

  function recordSignal(signalId, result, detail = '') {
    state.consumedSignals.push({ signalId, at: stamp(), result, detail });
    state.consumedSignals = state.consumedSignals.slice(-500);
    state.lastSignalId = signalId;
  }

  function makePlan(current, signal) {
    const targets = new Map(signal.portfolio.map(item => [item.symbol, item]));
    const orders = [];
    const skipped = [];
    const openByCode = new Map();
    for (const order of current.orders || []) {
      if (!openOrder(order)) continue;
      const list = openByCode.get(order.code) || [];
      list.push(order);
      openByCode.set(order.code, list);
    }
    const positionByCode = new Map((current.positions || []).map(position => [position.code, position]));
    const pushOrder = (code, side, quantity, targetQuantity, quote) => {
      if (!integer(quantity, 100) || quantity % 100 !== 0) return;
      const intentId = makeIntentId({ accountId: current.id, signalId: signal.signal_id, code, side, quantity, targetQuantity });
      orders.push({
        intent_id: intentId,
        code,
        side,
        type: 'market',
        tif: 'IOC',
        qty: quantity,
        strategy_id: signal.strategy_id,
        signal_id: signal.signal_id,
        source_binding: current.sourceBinding,
        signal_time: quote.sourceTime,
        quote_sequence: quote.sequence,
        target_quantity: targetQuantity,
        expires_at: signal.expires_at,
      });
    };
    for (const position of current.positions || []) {
      if (!position.qty || targets.has(position.code)) continue;
      if ((openByCode.get(position.code) || []).some(order => !order.strategyId)) {
        skipped.push({ code: position.code, reason: '存在手工未完成委托' });
        continue;
      }
      const quote = current.quotes.find(item => item.code === position.code);
      if (!quote || quote.problem) { skipped.push({ code: position.code, reason: quote?.problem || '缺少有效行情' }); continue; }
      pushOrder(position.code, 'sell', position.sellable, 0, quote);
      if(position.sellable<position.qty)skipped.push({code:position.code,reason:'T+1或卖单预留导致可卖数量不足'});
    }
    for (const [code, target] of targets) {
      const quote = current.quotes.find(item => item.code === code);
      const position = positionByCode.get(code) || { qty: 0, sellable: 0 };
      if (!quote || quote.problem) { skipped.push({ code, reason: quote?.problem || '缺少有效行情' }); continue; }
      if ((openByCode.get(code) || []).some(order => !order.strategyId)) {
        skipped.push({ code, reason: '存在手工未完成委托' });
        continue;
      }
      const openBuys = (openByCode.get(code) || []).filter(order => order.side === 'buy').reduce((sum, order) => sum + order.qty - order.filled, 0);
      const openSells = (openByCode.get(code) || []).filter(order => order.side === 'sell').reduce((sum, order) => sum + order.qty - order.filled, 0);
      const effectiveQuantity = position.qty + openBuys - openSells;
      const targetQuantity = target.target_quantity == null
        ? Math.floor((current.total * target.target_weight) / quote.last / 100) * 100
        : target.target_quantity;
      const delta = targetQuantity - effectiveQuantity;
      if (delta > 0) pushOrder(code, 'buy', Math.floor(delta / 100) * 100, targetQuantity, quote);
      if (delta < 0) pushOrder(code, 'sell', Math.min(Math.floor((-delta) / 100) * 100, position.sellable), targetQuantity, quote);
      if(delta<0&&position.sellable<Math.floor((-delta)/100)*100)skipped.push({code,reason:'T+1或卖单预留导致可卖数量不足'});
    }
    return { orders, skipped, targetCount: targets.size, intentCount: orders.length };
  }

  async function consume(batch, meta = {}) {
    if (!state.running || disposed) return status();
    if(meta.sessionEnded){pause(meta.calendarKnown?'交易会话结束，盘中策略执行已暂停':'交易日历未知，盘中策略执行已暂停');return status();}
    if(!batch)return status();
    const token=generation;
    try {
      let current=account();
      if(!current?.available||current.id!==state.accountId){pause('账户已切换，盘中策略执行已暂停');return status();}
      if(!current.integrity?.ok){pause('账户账本核对失败，盘中策略执行已暂停');return status();}
      if(current.halted){pause(`账户已风控暂停：${current.haltReason||'未知原因'}`);return status();}
      const raw=await signalProvider(state.strategyId);
      if(token!==generation||!state.running||account().id!==current.id)return status();
      current=account();
      const validated=validateSignal(raw,state.strategyId,current,stamp(),{checkPool:!current.accountSetup});
      const signal=validateSignal(accountSignal(validated,current),state.strategyId,current,stamp()),identityHash=signalIdentity(raw),signalHash=digest(raw);
      const receipt=desk.strategyReceipt({account_id:current.id,strategy_id:signal.strategy_id,signal_id:signal.signal_id});
      if(receipt){
        if(receipt.identityHash&&receipt.identityHash!==identityHash)throw Error('相同策略信号编号的目标内容已经变化，拒绝重复消费');
        if(state.lastSignalId!==signal.signal_id){recordSignal(signal.signal_id,'recovered','账户账本已有持久化回执');state.lastEvent={at:stamp(),result:'recovered',signalId:signal.signal_id,intents:receipt.orderIds.length};state.lastError=null;state.revision++;save();}
        return status();
      }
      const consumed=state.consumedSignals.find(item=>item.signalId===signal.signal_id);
      if(consumed){if(consumed.identityHash&&consumed.identityHash!==identityHash)throw Error('相同策略信号编号的内容已经变化');return status();}
      if(signal.action==='RECORD_ONLY'){
        recordSignal(signal.signal_id,'record_only',signal.metadata?.export_warning||'策略门禁未允许交易');state.consumedSignals.at(-1).identityHash=identityHash;state.lastEvent={at:stamp(),result:'record_only',signalId:signal.signal_id};state.revision++;save();return status();
      }
      if(state.lastDecisionAt&&Date.parse(stamp())-Date.parse(state.lastDecisionAt)<state.minSignalIntervalMs)return status();
      const plan=makePlan(current,signal);
      const required=new Set([...signal.portfolio.map(row=>row.symbol),...(current.positions||[]).filter(row=>row.qty>0).map(row=>row.code)]);
      for(const code of required){
        const quote=current.quotes.find(row=>row.code===code);
        const incoming=provider=>batch.providers?.find(row=>row.provider===provider)?.data?.find(q=>q.code===code);
        if(!current.lastSnapshot?.acceptedCodes?.includes(code)||!incoming(quote?.crossCheckProvider)||
           Date.parse(incoming(quote?.quoteSource)?.source_time)!==Date.parse(quote?.sourceTime))
          plan.skipped.push({code,reason:'本轮行情未通过账户校验，等待完整新样本'});
      }
      if(plan.skipped.length){state.lastPlan={signalId:signal.signal_id,...plan,result:'waiting'};state.lastError=null;state.lastEvent={at:stamp(),result:'waiting',signalId:signal.signal_id,detail:plan.skipped.map(row=>row.code+' '+row.reason).join('；')};state.revision++;save();return status();}
      if(!current.tradingEnabled)current=desk.action({account_id:current.id,expected_revision:current.revision,request_id:`intraday-enable-${current.id}-${current.revision}`,action:'resume-trading'});
      if(!current.signalsEnabled)current=desk.action({account_id:current.id,expected_revision:current.revision,request_id:`intraday-signals-${current.id}-${current.revision}`,action:'signals',enabled:true});
      const batchRequestId=`intraday-batch-${digest({accountId:current.id,strategyId:signal.strategy_id,signalId:signal.signal_id}).slice(0,48)}`;
      const result=desk.applyStrategySignals({account_id:current.id,expected_revision:current.revision,request_id:batchRequestId,strategy_id:signal.strategy_id,signal_id:signal.signal_id,intents:plan.orders,signal_identity_hash:identityHash,signal_hash:signalHash});
      const outcome=result.duplicate?'recovered':plan.intentCount?'submitted':'no_change';
      recordSignal(signal.signal_id,outcome);state.consumedSignals.at(-1).identityHash=identityHash;
      state.lastDecisionAt=stamp();state.lastPlan={signalId:signal.signal_id,signalHash,batchRequestId,...plan,result:outcome,submittedRevision:result.revision};state.lastEvent={at:stamp(),result:outcome,signalId:signal.signal_id,intents:plan.intentCount};state.lastError=null;state.revision++;
      const evidencePath=join(evidenceDir,`${digest({accountId:current.id,strategyId:signal.strategy_id,signalId:signal.signal_id})}.json`);
      if(!existsSync(evidencePath))atomic(evidencePath,{schema:'paper.intraday-evidence.v1',createdAt:stamp(),accountId:current.id,signalHash,identityHash,sourceSignal:raw,accountConfigurationHash:current.accountSetup?digest(current.accountSetup):null,signal,plan,accountRevision:result.revision,brokerExecutionAllowed:false,note:'盘中纸面模型估算，不是交易所成交证明'});
      save();return status();
    } catch (error) {
      if(token!==generation||!state.running)return status();
      state.lastError = error.message;
      state.lastEvent = { at: stamp(), result: 'blocked', detail: error.message };
      state.revision++;
      save();
      return status();
    }
  }

  function start(body) {
    const { current, provider } = guard(body);
    if (state.running) {
      if (state.accountId === current.id && state.strategyId === body.strategy_id && state.provider === provider) return status();
      throw Error('已有其他账户或策略的盘中执行任务');
    }
    const center = marketCenter.status();
    if (!center?.collection?.running) throw Error('请先开启统一真实行情采集，再开启盘中策略执行');
    generation++;
    state = {
      ...state,
      enabled: true,
      running: true,
      accountId: current.id,
      strategyId: body.strategy_id,
      provider,
      codes: current.quotes.map(quote => quote.code),
      minSignalIntervalMs: Number.isInteger(body.min_signal_interval_ms) ? Math.max(5000, Math.min(3600000, body.min_signal_interval_ms)) : state.minSignalIntervalMs,
      lastDecisionAt: null,
      lastSignalId: null,
      lastEvent: { at: stamp(), result: 'started' },
      lastPlan: null,
      lastError: null,
      consumedSignals: state.accountId===current.id&&state.strategyId===body.strategy_id?state.consumedSignals:[],
      revision: state.revision + 1,
      notice: '盘中策略执行已开启；等待行情批次和当前有效 signal.v1',
      brokerExecutionAllowed: false,
    };
    try{unsubscribe = marketCenter.subscribe(`paper-intraday-${current.id}`, consume, { codes: state.codes });save();}
    catch(error){unsubscribe?.();unsubscribe=null;state.running=false;state.enabled=false;state.lastError=error.message;throw error;}
    return status();
  }

  function pause(reason = '盘中策略执行已暂停') {
    generation++;
    state.running = false;
    state.enabled = false;
    state.notice = reason;
    state.lastEvent = { at: stamp(), result: 'paused', detail: reason };
    state.revision++;
    unsubscribe?.();
    unsubscribe = null;
    save();
    return status();
  }

  async function once(body) {
    const { current,provider } = guard(body);
    const center = marketCenter.status();
    if (!center?.collection?.running) throw Error('请先开启统一真实行情采集');
    if (state.running) throw Error('盘中策略执行已经开启');
    generation++;
    state = { ...state, enabled: true, running: true, accountId: current.id, strategyId: body.strategy_id, provider, codes: current.quotes.map(quote => quote.code),lastDecisionAt:null,consumedSignals:state.accountId===current.id&&state.strategyId===body.strategy_id?state.consumedSignals:[],revision: state.revision + 1 };
    const batch = marketCenter.cachedBatch(state.codes,{currentOnly:true});
    try{await consume(batch,{manual:true});}finally{pause('单次策略检查结束');}
    return status();
  }

  function startWithFeed(body,feed){
    const {provider}=guard(body);
    const previous=feed.status();let started=false;
    if(previous.running&&(previous.accountId!==body.account_id||previous.provider!==provider))throw Error('行情接收绑定了其他账户或来源，请先暂停');
    try{if(!previous.running||previous.collectorRunning===false){feed.start({...body,provider});started=true;}return {feed:feed.status(),trader:start(body)};}
    catch(error){if(started&&!previous.running)feed.pause();throw error;}
  }

  save();
  if (saved?.running) {
    state.running = false;
    state.enabled = false;
    state.notice = '服务重启后盘中策略执行已暂停，请显式重新开启';
    save();
  }
  return { status, check:body=>{guard(body);return {ok:true};}, start, startWithFeed, pause, once, dispose() {generation++;disposed = true; unsubscribe?.(); unsubscribe = null; } };
}
