// Independent PAPER workflows. Only the backend may resolve a dynamic target portfolio.
import {createStrategyFlow, strategyPool, accountSummary, tradingReason, createQuotePump, subscriptionKey} from './paper-strategy-flow.mjs';
import {existsSync, readFileSync, mkdirSync, writeFileSync, renameSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createPaperDesk, paperDeskRoot} from './paper-desk.mjs';
import {paperHash, paperDay} from './paper-execution.mjs';
import {snapshotPhase} from './paper-snapshot.mjs';
import {freshReferences,inspectPaperQuotes} from './paper-quote-health.mjs';
import {readStrategyMinutes} from './paper-strategy-market.mjs';
import {scanPaperCandidates, demoMinuteHistory} from './paper-auto-scan.mjs';
import {recordPaperSignalDay} from './paper-signal-days.mjs';

const read = file => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
function atomic(file, data) {
  mkdirSync(dirname(file), {recursive:true});
  const tmp = file + '.' + randomUUID() + '.tmp';
  writeFileSync(tmp, JSON.stringify(data));
  renameSync(tmp, file);
}
const numberIn = (x, min, max) => Number.isInteger(x) && x >= min && x <= max;
const open = order => ['待成交','部分成交'].includes(order.status);
const shortId = value => paperHash(value).slice(0,48);
const schema = 'paper.automation.v1';
const modes = ['strategy','ai'];

function practiceSignal(account) {
  const universe=account.quotes.filter(q=>Number(account.day.slice(-2))%2===0 || q.code!=='SIM001');
  return {
    schema_version:'signal.v1', strategy_id:'offline_equal_weight', strategy_version:'demo.v1',
    signal_id:'sim-' + account.day, signal_date:account.day, action:'TARGET_PORTFOLIO',
    gate_status:'ready_local_paper_watch', effective_at:account.day+'T09:30:00+08:00',
    expires_at:account.day+'T15:00:00+08:00', provenance:{source:'virtual.generator.v1'},
    portfolio:universe.map(({code},i)=>({symbol:code,rank:i+1,asset_type:'stock',target_weight:Number((1/universe.length).toFixed(12))})),
  };
}
function defaults(mode) {
  return {schema, mode, revision:0, accountId:null, source:'demo', running:false, autoBuy:false, autoSell:false,
    pool:[],sync:{codes:[],status:'未同步',at:null},strategyName:null,
    intervalSec:30, maxPositions:5, budgetPct:10, scanCount:0, lastScanAt:null, nextScanAt:null,
    model:null, strategyId:null, signalId:null, signalDate:null, selectionDate:null, permission:'离线演练', candidates:[], skipped:[],
    logs:[], status:'未创建', detail:'创建独立模拟账户后，可先扫描再确认买入。', brokerExecutionAllowed:false};
}

export function createPaperAutomation({projectRoot, sourceDesk, marketCenter, signalProvider, historyProvider, catalogProvider, screen, research, supplied, fetchQuotes,
    quoteMode=process.env.MQUANT_PAPER_QUOTE_MODE||'dual',now=()=>new Date(), timers=true}={}) {
  if(!['dual','tencent-only'].includes(quoteMode))throw Error('模拟盘报价模式无效');
  const single=quoteMode==='tencent-only';
  const dataDir = join(projectRoot,'outputs/live-market-data');
  const stamp = () => now().toISOString();
  const calendar = () => {
    const dates = read(join(dataDir,'calendar.json')).dates;
    if (!Array.isArray(dates) || !dates.length || dates[0]>paperDay(now()) || dates.at(-1)<paperDay(now()))
      throw Error('交易日历未覆盖当前日期');
    return dates;
  };
  const flow=createStrategyFlow({now,catalogProvider,screen,calendar,signalProvider,research});
  const pump=createQuotePump({marketCenter,fetchQuotes,calendar,now,supplied,quoteMode});
  function binding() {
    try {
      const a = sourceDesk?.status();
      const profile = a?.accountSetup;
      const available = Boolean(a?.available && a.integrity.ok && a.source==='external' &&
        a.executionPolicy==='snapshot-delta-paper.v1' && ['platform','market-screen'].includes(profile?.sourceKind)
        && profile.targets.every(t=>profile.originalTargets.some(o=>o.symbol===t.symbol)));
      return {available,id:a?.id, strategyId:profile?.strategyId,action:profile?.action,
        reason:available?'':'请在第 2 步先创建绑定平台策略或市场筛选的双源报价账户。'};
    } catch {return {available:false,reason:'当前策略账户无法核对，仍可使用离线演练。'};}
  }

  function createLane(mode) {
    const root = paperDeskRoot(projectRoot,mode);
    const desk = createPaperDesk({projectRoot,namespace:mode,now,timers:false});
    const file = join(root,'automation.json');
    const savedFile = id => join(root,'profiles',id+'.json');
    let s = defaults(mode), fault = null, references = {};
    let ids = [], ignored = [], seen = [];
    const set = (status,detail) => {
      s.status = status;
      s.detail = detail;
      s.logs.unshift({at:stamp(),message:status+' · '+detail});
      s.logs.length = Math.min(s.logs.length,60);
    };
    const save = () => {
      s.revision++;
      const state = {s,ids,ignored,seen};
      try {
        atomic(file,{state,checksum:paperHash(state)});
      } catch (e) {
        s.running=false;
        fault='写入自动交易状态失败，请先核对账本';
        throw e;
      }
    };
    try {
      if (existsSync(file)) {
        const {state,checksum} = read(file);
        if(checksum!==paperHash(state) || state.s.schema!==schema || state.s.mode!==mode ||
            state.s.accountId!==desk.status().id) throw Error('状态与当前账户不一致');
        ({s,ids,ignored,seen}=state);
        s={...defaults(mode),...s,autoSell:false,sync:{codes:[],status:'已暂停',at:null}};
        s.running=false;
        s.autoBuy=false;
        s.nextScanAt=null;
        s.candidates=[];
        set('已暂停','服务重启已关闭自动买卖。请核对持仓和余单后重新扫描。');
        save();
      } else if (desk.status().available) throw Error('缺少自动交易控制记录');
    } catch(e) {
      fault='状态核对失败，已阻止自动执行。'+e.message;
      s.running=false;
    }
    const view = () => {
      try {
        const a=desk.status();
        // Keep the UI payload independent of the potentially large event and price history.
        const {events,equityHistory,flows,...account}=a;
        if(single&&s.source==='dynamic')account.model='腾讯单源，未做跨源核验。模拟成交按同日连续成交量增量的 1% 估算，受盘口数量限制。';
        const {accounts,deleted,binRevision}=desk.accounts();
        const observations=s.running&&!fault?freshReferences(references,+now()):{};
        return structuredClone({...s,quoteMode:s.source==='dynamic'?quoteMode:'dual',observations,account,accounts,deleted,binRevision,summary:accountSummary(a),...(fault?{status:'已阻止',detail:fault,running:false,autoBuy:false,autoSell:false}:{})});
      } catch {
        return {...defaults(mode),status:'账本异常',detail:'账户读取失败，已阻止交易',account:{available:false},accounts:[]};
      }
    };
    const command = (a,action,extra={}) => desk.action({account_id:a.id, expected_revision:a.revision,
      request_id:'auto-'+randomUUID(),action,...extra});
    function capture(a,{signal,pool=[],candidates=[],skipped=[],selectionOnly=false,
      signalId:signalIdOverride,sourceDay:sourceDayOverride,signalDay:signalDayOverride,selectionDate:selectionDateOverride}={}){
      try{
        const selectionDate=signal?.metadata?.selection_date||selectionDateOverride||null;
        const sourceDay=selectionDate||signal?.provenance?.source_date||signal?.provenance?.as_of||sourceDayOverride||null;
        const signalDay=signal?.signal_date||signalDayOverride||a.day;
        const signalId=signal?.signal_id||signalIdOverride||null;
        const common={at:a.source==='virtual'?a.clock:stamp(),signalId,sourceDay,signalDay,
          metadata:{...(signal?.metadata||{}),...(selectionDate?{selection_date:selectionDate}:{})}};
        const quotes=a.quotes.map(row=>({code:row.code,name:row.name,last:row.last,sourceTime:row.sourceTime,
          quoteSource:row.quoteSource,quoteMode:row.quoteMode,crossCheckProvider:row.crossCheckProvider}));
        if(sourceDay&&sourceDay!==a.day)recordPaperSignalDay(projectRoot,mode,a.id,{...common,day:sourceDay,pool});
        if(!selectionOnly||!sourceDay||sourceDay===a.day)recordPaperSignalDay(projectRoot,mode,a.id,
          {...common,day:a.day,pool:!sourceDay||sourceDay===a.day?pool:[],candidates,skipped,quotes});
        if(s.signalHistoryWarning)delete s.signalHistoryWarning;
      }catch{
        s.signalHistoryWarning='逐日信号暂时无法写入，请检查模拟盘数据目录。成交账本独立保存。';
      }
    }
    function check(a) {
      if(!a.available || a.id!==s.accountId || !a.integrity.ok || a.brokerExecutionAllowed!==false)
        throw Error('请核对独立模拟账户、账本及版本');
      if (a.halted) throw Error('账户风控暂停 · '+a.haltReason);
    }
    function stop(a,detail) {
      references={};
      s.running=false;
      s.autoBuy=s.autoSell=false;
      s.sync.status='已暂停';
      s.nextScanAt=null;
      s.candidates=[];
      if(a.available && a.id===s.accountId && a.integrity.ok && (a.signalsEnabled || a.orders.some(open)))
        command(a,'manual-takeover');
      set('已暂停',detail);
    }
    function nextPrices(a, delivered) {
      if(a.source==='virtual')return command(a,'step');
      const dates = calendar();
      const phase = snapshotPhase(stamp(),dates);
      if(phase!=='continuous') {
        if(phase!=='break' && a.orders.some(open)) command(a,'market-close');
        set('等待开盘','当前不在连续交易时段，未发起行情请求。');
        return null;
      }
      const codes = a.quotes.map(q=>q.code);
      if(!codes.length)return null;
      // A scheduled scan must not reconstruct a tradable batch from independent
      // cache entries. Only the next live pump can complete this decision.
      if(!delivered && s.running && s.source==='dynamic' && fetchQuotes){
        const reason=s.sync.health?.verified<codes.length?s.sync.health.detail:single?'等待本轮腾讯单源报价。':'等待本轮双源报价。';
        if(!s.sync.health)s.sync.status='等待首批报价';
        if(s.status!=='等待行情'||s.detail!==reason)set('等待行情',reason);
        return null;
      }
      const tencentOnly=single && s.source==='dynamic' && a.accountSetup?.dynamic;
      const mode=tencentOnly?'tencent-only':'dual';
      const batch = delivered||marketCenter.cachedBatch(codes);
      const provider = a.sourceBinding.split('.')[2];
      const primary = batch.providers.find(p=>p.provider===(tencentOnly?'tencent':provider));
      const previousTimes=new Map(a.quotes.map(q=>[q.code,q.sourceTime]));
      const advancing=primary?.data?.some(q=>codes.includes(q.code)&&
        (!previousTimes.get(q.code) || Date.parse(q.source_time)>Date.parse(previousTimes.get(q.code))));
      const peer=batch.providers.find(p=>p.provider===(provider==='sina'?'tencent':'sina'));
      const paired=peer?.data?.some(q=>codes.includes(q.code));
      const next=advancing&&(tencentOnly||paired)
        ?desk.acceptSnapshots({account_id:a.id,batch,provider,calendar:dates,quoteMode:mode}):null;
      const report=inspectPaperQuotes(batch,codes,provider,stamp(),next?.lastSnapshot,mode);
      references=report.references;
      s.sync={codes,at:s.sync.at,status:report.status,health:report.health};
      if(!next || report.health.verified!==codes.length || next.lastSnapshot.rejected.length) {
        s.candidates=s.candidates.filter(c=>c.status!=='pending');
        if(s.status!=='等待行情'||s.detail!==report.health.detail)set('等待行情',report.health.detail);
        return null;
      }
      s.sync.at=report.health.at;
      return next;
    }
    function evaluate(a,resolved) {
      const demo=a.source==='virtual';
      const signal=demo ? practiceSignal(a) : a.accountSetup?.dynamic ?
        (resolved||flow.resolve(a.accountSetup)).signal : signalProvider(a.accountSetup);
      if(!signal) throw Error('当前策略信号不可用');
      const codes = a.quotes.map(q=>q.code);
      let history={};
      if(mode==='ai' && signal.action==='TARGET_PORTFOLIO' && a.accountSetup?.action!=='RECORD_ONLY') {
        if(demo) history=demoMinuteHistory(codes,new Date(a.clock));
        else for(const code of codes) {
          try {
            history[code]=historyProvider ? historyProvider(code,now()) :
              readStrategyMinutes(read(join(dataDir,'intraday-trial','minute-cache',code+'.json')),code,now()).rows;
          } catch {history[code]=[];}
        }
      }
      const {generated_at,...stable}=signal;
      const identity=paperHash(stable);
      const key=shortId([a.id,signal.strategy_id,signal.signal_id]);
      const candidateId=code=>'op-'+shortId([key,code]);
      const excludedCodes={};
      for(const code of codes) {
        const id=candidateId(code);
        if(ignored.includes(id))excludedCodes[code]='本次来源信号已手动跳过';
        else if(a.orders.some(o=>o.intentId===id))excludedCodes[code]='本次来源信号已报单';
      }
      const result=scanPaperCandidates({account:a,signal,mode,history,now:now(),maxPositions:s.maxPositions,budgetPct:s.budgetPct,excludedCodes});
      const prior=seen.find(row=>row.key===key);
      if(prior && prior.identity!==identity) throw Error('同编号信号的内容发生变化，已停止执行');
      if(!prior && !result.blocked)seen=[{key,identity},...seen].slice(0,500);
      const candidates=result.candidates.map(row=>({...row,id:candidateId(row.code),status:'pending'}));
      return {result,identity,signal,candidates};
    }

    function submit(a,decision,rows) {
      const {signal,result,identity}=decision;
      if(!rows.length || result.blocked)throw Error(result.blocked || '没有可提交的候选');
      if(a.source==='external' && snapshotPhase(stamp(),calendar())!=='continuous')
        throw Error('已离开连续交易时段，请重新扫描');
      const batchId='ab-'+shortId([a.id,identity,rows.map(r=>r.id)]);
      const intents=rows.map(row=>({
        code:row.code, side:row.side, type:'market', tif:'IOC', qty:row.qty, intent_id:row.id,
        source_binding:a.sourceBinding, quote_sequence:row.quoteSequence,
        signal_time:row.sourceTime, expires_at:signal.expires_at,
      }));
      // Write the input before committing. Only the corresponding ledger receipt proves submission.
      const evidence={schema:'paper.automation-decision.v1',mode,at:stamp(),accountId:a.id,revision:a.revision,
        source:signal,sourceHash:result.sourceHash,identity,model:result.model,rows,intents,selection:s.pool,
        settings:{autoBuy:s.autoBuy,autoSell:s.autoSell,maxPositions:s.maxPositions,budgetPct:s.budgetPct},
        brokerExecutionAllowed:false};
      const path=join(root,'decisions',batchId+'.json');
      atomic(path,evidence);
      if(!a.tradingEnabled)a=command(a,'resume-trading');
      if(!a.signalsEnabled)a=command(a,'signals',{enabled:true});
      const next=desk.applyStrategySignals({account_id:a.id,expected_revision:a.revision,request_id:batchId,
        strategy_id:signal.strategy_id,signal_id:batchId,signal_identity_hash:identity,
        signal_hash:result.sourceHash,intents});
      for(const item of rows) {
        const current=s.candidates.find(c=>c.id===item.id);
        current.status='submitted';
        current.orderId=next.orders.find(o=>o.intentId===item.id)?.id;
        current.batchId=batchId;
      }
      const buys=rows.filter(r=>r.side==='buy').length;
      set('委托已提交','买入 '+buys+' 笔，卖出 '+(rows.length-buys)+' 笔，等待后续行情模拟撮合。');
    }
    function reschedule() {
      s.nextScanAt=s.running ? new Date(+now()+s.intervalSec*1000).toISOString() : null;
    }
    function scan(a,alreadySynced=false) {
      check(a);
      s.scanCount++;
      s.lastScanAt=stamp();
      s.candidates=[];
      s.skipped=[];
      reschedule();
      const previous=a;
      let resolved;
      s.awaitingBatch=false;
      if(a.accountSetup?.dynamic) {
        const phase=snapshotPhase(stamp(),calendar());
        s.sync.codes=a.quotes.map(q=>q.code);
        if(phase!=='continuous') {
          references={};
          if(phase!=='break' && a.orders.some(open))command(a,'market-close');
          if(s.signalDate!==paperDay(now()))s.pool=[];
          s.sync.status='等待开盘';
          set('等待开盘','当前未处于连续交易时段，开盘后自动核对目标组合。');
          return;
        }
        resolved=flow.resolve(a.accountSetup,{launch:true});
        const reason=resolved.reason||tradingReason(resolved.signal,a.accountSetup,now());
        if(reason){
          if(a.orders.some(open))command(a,'manual-takeover');
          s.pool=[];
          s.permission=resolved.signal?.action==='RECORD_ONLY'?'仅记录':'等待信号';
          s.sync.status=s.sync.codes.length?'保留原池监控':'等待信号';
          set('等待信号',reason);
          return;
        }
        const signal=resolved.signal;
        if(a.accountSetup.signalId!==signal.signal_id&&a.orders.some(open))a=command(a,'manual-takeover');
        const synced=desk.syncUniverse({account_id:a.id,expected_revision:a.revision,request_id:'pool-'+randomUUID(),signal});
        if(synced.revision!==a.revision){
          alreadySynced=false;
          references={};
          s.sync={codes:[],at:null,status:'等待首批报价'};
        }
        a=synced;
        s.pool=strategyPool(signal,resolved.selection,a.quotes);
        capture(a,{signal,pool:s.pool,selectionOnly:true});
        s.sync.codes=a.quotes.map(q=>q.code);
        s.permission='模拟交易';
        s.signalId=signal.signal_id;
        s.signalDate=signal.signal_date;
        s.selectionDate=signal.metadata?.selection_date||signal.provenance?.source_date||null;
        s.expiresAt=signal.expires_at;
      }
      if(a.source==='external' || a.orders.some(open) || s.scanCount>1) {
        if(!alreadySynced)a=nextPrices(a);
        if(!a) {
          s.awaitingBatch=s.source==='dynamic'&&s.status==='等待行情';
          return;
        }
        check(a);
        if(a.trades.length>previous.trades.length)
          set('撮合完成','新增 '+(a.trades.length-previous.trades.length)+' 笔模拟成交。');
        if(a.source==='virtual' && a.quotes[0].phase==='closed') {
          stop(a,'本轮演练已收盘，点击下一演练日可继续。');
          return;
        }
      }
      const decision=evaluate(a,resolved);
      const {signal,result,candidates}=decision;
      s.pool=strategyPool(signal,resolved?.selection,a.quotes);
      if(a.source==='virtual')s.sync={codes:a.quotes.map(q=>q.code),at:a.clock,status:'已同步'};
      s.permission=a.source==='virtual'?'离线演练':
        signal.action==='RECORD_ONLY'||a.accountSetup.action==='RECORD_ONLY'?'仅记录':'模拟交易';
      Object.assign(s,{candidates,skipped:result.skipped,model:result.model,strategyId:result.strategyId,
        signalId:result.signalId,signalDate:signal.signal_date,selectionDate:signal.metadata?.selection_date||signal.provenance?.source_date||null,expiresAt:signal.expires_at,
        sourceHash:result.sourceHash,strategyVersion:result.strategyVersion});
      capture(a,{signal,pool:s.pool,candidates,skipped:result.skipped});
      if(result.blocked) {
        set(s.permission==='仅记录'?'仅记录':'未通过检查',result.blocked);
        return;
      }
      if(!candidates.length) {
        set('扫描完成','没有新候选。'+(s.skipped[0]?.reason||''));
      } else {
        const planned=candidates.filter(c=>c.side==='sell'?s.autoSell:s.autoBuy);
        if(planned.length)submit(a,decision,planned);
        else set('等待确认',candidates.length+' 笔候选。可逐笔确认或跳过。');
      }
    }
    function handleCandidate(a,body) {
      const item=s.candidates.find(c=>c.id===body.candidate_id && c.status==='pending');
      if(!item)throw Error('候选已变化，请刷新后核对');
      if(body.action==='skip') {
        item.status='skipped';
        if(s.signalId)capture(a,{signal:{signal_id:s.signalId,signal_date:s.signalDate,
          metadata:{selection_date:s.selectionDate}},skipped:[{...item,reason:'本次来源信号已手动跳过'}]});
        ignored=[item.id,...ignored].slice(0,2500);
        set('已跳过',item.code+' 本信号不再提交委托。');
        return;
      }
      const decision=evaluate(a);
      const row=decision.candidates.find(c=>c.id===item.id);
      if(!row || row.side!==item.side || row.side!==body.action || row.qty!==item.qty || row.quoteSequence!==item.quoteSequence ||
          row.sourceTime!==item.sourceTime || row.price!==item.price || row.score!==item.score)
        throw Error('候选或行情已变化，请先重新扫描。'+(decision.result.blocked||''));
      submit(a,decision,[row]);
    }
    function switchAccount(a,body) {
      if(s.running || a.orders?.some(open)) throw Error('请先暂停扫描并撤销余单');
      const params={expected_id:a.id??null,expected_revision:a.revision??null,request_id:body.request_id};
      let next;
      const settings={intervalSec:body.intervalSec??30,budgetPct:body.budgetPct??10,maxPositions:body.maxPositions??5};
      if(!numberIn(settings.intervalSec,5,3600)||!numberIn(settings.maxPositions,1,10)||!numberIn(settings.budgetPct,1,20))
        throw Error('扫描间隔、持仓上限或预算不合法');
      let selected;
      if(a.available){
        const profile={s,seen,ignored};
        atomic(savedFile(a.id),{...profile,checksum:paperHash(profile)});
      }
      let previous=null;
      if(body.action==='restore') {
        if(a.id===body.restore_id)throw Error('已是当前账户');
        if(!/^[a-f0-9-]{36}$/.test(body.restore_id))throw Error('账户编号无效');
        const target=desk.accounts().accounts.find(row=>row.id===body.restore_id);
        if(!target?.integrity?.ok||!existsSync(savedFile(body.restore_id)))throw Error('策略账户或已保存的配置缺失，请核对账户列表');
        previous=read(savedFile(body.restore_id));
        const {checksum,...payload}=previous;
        if(previous.s?.accountId!==target.id||previous.s.mode!==mode||previous.s.strategyId!==target.strategyId||
           (checksum&&checksum!==paperHash(payload)))throw Error('策略配置与所选账户不一致，已保留当前账户');
        next=desk.restore({...params,account_id:body.restore_id,target_revision:body.target_revision});
      } else if(body.source==='demo') {
        next=desk.begin({...params,source:'virtual',initialCash:body.initialCash,count:5,accountName:body.account_name});
      } else if(body.source==='dynamic') {
        const catalog=flow.catalog({refresh:true});
        if(catalog.error)throw Error(catalog.error);
        selected=catalog.strategies.find(r=>r.id===body.strategy_id&&r.source!=='demo');
        if(selected&&(body.strategy_version!==undefined||research?.handles(selected.id))&&selected.version!==body.strategy_version)
          throw Error('策略版本已变化，请重新选择');
        if(!selected?.canCreate)throw Error(selected?.reason||'请选择可配置的已准入策略');
        next=desk.beginDynamic({...params,initial_cash:body.initialCash,account_name:body.account_name??((mode==='ai'?'AI':'策略')+' · '+selected.name).slice(0,40),
          strategy_id:selected.id,strategy_version:selected.version,provider:single?'tencent':'sina',source_kind:selected.source});
      } else if(body.source==='bound') {
        const main=binding();
        if(!main.available || main.id!==body.source_id)throw Error(main.reason||'主账户已切换，请刷新');
        next=desk.beginConfigured({...params,initial_cash:body.initialCash,account_name:body.account_name},sourceDesk.status());
      } else throw Error('请选择演练或绑定策略');
      const oldRevision=s.revision;
      references={};
      s={...defaults(mode),...settings,...previous?.s,accountId:next.id,revision:oldRevision,
        source:next.source==='virtual'?'demo':next.accountSetup?.dynamic?'dynamic':'bound',running:false,autoBuy:false,autoSell:false,
        strategyName:selected?.name||previous?.s?.strategyName||(next.source==='virtual'?'离线演练 · 等权轮换':next.accountName),
        sync:{codes:next.quotes.map(q=>q.code),at:null,status:'未同步'},
        nextScanAt:null,candidates:[],skipped:[],strategyId:next.accountSetup?.strategyId||'offline_equal_weight',
        permission:next.source==='virtual'?'离线演练':next.accountSetup.action==='RECORD_ONLY'?'仅记录':'模拟交易'};
      seen=previous?.seen||[];
      ignored=previous?.ignored||[];
      set('已暂停',body.action==='restore'?'已恢复独立账本，自动买卖已关闭。':
        s.source==='dynamic'?'空仓账户已就绪，扫描时按策略生成动态股票池。':
        s.source==='demo'?'5 只 SIM 虚拟股票，点击扫描一次查看候选。':'已复制策略配置，独立账户从零持仓开始。');
    }
    function configure(body) {
      const {intervalSec,maxPositions,budgetPct,autoBuy}=body;
      if(!numberIn(intervalSec,5,3600)||!numberIn(maxPositions,1,10)||!numberIn(budgetPct,1,20)||typeof autoBuy!=='boolean')
        throw Error('扫描间隔、持仓上限、预算或自动买入设置不合法');
      if((autoBuy||body.autoSell) && s.permission==='仅记录')throw Error('仅记录的策略不能启用自动买入或卖出');
      const autoSell=body.autoSell??false;
      if(typeof autoSell!=='boolean'||(autoSell&&s.source==='bound'))throw Error('该账户不支持自动卖出');
      Object.assign(s,{intervalSec,maxPositions,budgetPct,autoBuy,autoSell,candidates:[],skipped:[]});
      reschedule();
      set('设置已保存',autoBuy&&autoSell?'已开启自动模拟买卖。':autoBuy?'已开启自动模拟买入。':autoSell?'已开启自动模拟卖出。':'新候选需逐只确认。');
    }
    function guardedScan(a,alreadySynced=false) {
      try {scan(a,alreadySynced);}
      catch(e) {
        for(const row of s.candidates)if(row.status==='pending'){row.status='error';row.error=e.message;}
        stop(desk.status(),e.message);
        set('扫描暂停',e.message);
      }
    }
    function action(body) {
      if(fault)throw Error(fault);
      if(typeof body.request_id!=='string'||!/^[a-zA-Z0-9._:-]{1,100}$/.test(body.request_id))throw Error('缺少操作请求编号');
      const previous=ids.find(row=>row.id===body.request_id);
      const hash=paperHash(body);
      if(previous) {
        if(previous.hash!==hash)throw Error('请求编号冲突');
        return;
      }
      const a=desk.status();
      if((a.id??null)!==body.account_id || s.accountId!==body.account_id ||
          (body.revision!==s.revision && body.action!=='pause'))throw Error('账户状态已变化，请刷新再操作');
      if(['recycle','recover'].includes(body.action)){
        desk.manage({action:body.action,account_id:body.target_id,expected_id:a.id??null,
          target_revision:body.target_revision,bin_revision:body.bin_revision,request_id:body.request_id});
      }else if(['create','restore'].includes(body.action))switchAccount(a,body);
      else if(body.action==='pause')stop(a,'停止扫描与自动买卖，撤销策略余单，既有成交保留。');
      else {
        check(a);
        switch(body.action) {
          case 'configure':configure(body);break;
          case 'start':
            if(s.running)throw Error('扫描已启动');
            if(body.autoBuy!==undefined||body.autoSell!==undefined)
              configure({...s,autoBuy:body.autoBuy??false,autoSell:body.autoSell??false});
            s.startedAt=randomUUID();
            s.running=true;
            guardedScan(a);
            break;
          case 'scan':guardedScan(a);break;
          case 'next-day': {
            if(a.source!=='virtual'||a.orders.some(open))throw Error('仅无待成交委托的演练账户可换日');
            const next=command(a,'next-day');
            s.candidates=[];s.skipped=[];s.pool=[];
            s.sync={codes:next.quotes.map(q=>q.code),status:'已同步',at:next.clock};
            set('已换日','模拟时钟已进入 '+next.day+'，持仓按 T+1 重新计算可卖数量。');
            guardedScan(next,true);
            break;
          }
          case 'advance': {
            if(a.source!=='virtual')throw Error('仅演练允许手动推进行情');
            const next=nextPrices(a);
            s.sync={codes:next.quotes.map(q=>q.code),status:'已同步',at:next.clock};
            s.candidates=[];
            s.skipped=[];
            set('演练已推进','本轮新增 '+(next.trades.length-a.trades.length)+' 笔成交。'+
              (next.trades.length===a.trades.length?'可重新扫描候选。':'查看持仓和成交明细。'));
            break;
          }
          case 'buy':case 'sell':case 'skip':handleCandidate(a,body);break;
          default:throw Error('未知的自动模拟操作');
        }
      }
      ids=[{id:body.request_id,hash},...ids].slice(0,200);
      save();
    }
    function subscription(){
      if(fault||!s.running||s.source!=='dynamic')return null;
      const codes=s.sync.codes;
      return {codes,token:subscriptionKey(s,codes)};
    }
    function receive(token,batch,error){
      if(subscription()?.token!==token)return;
      try{
        const a=desk.status();
        check(a);
        if(error)throw error;
        const pendingDecision=s.awaitingBatch;
        const wasWaiting=s.status==='等待行情';
        if(research?.handles(a.accountSetup?.strategyId)&&a.orders.some(open)){
          const current=flow.resolve(a.accountSetup);
          if(!current.signal||current.signal.signal_id!==a.accountSetup.signalId){
            stop(a,'信号已失效或发生变化，已撤销模拟余单。');
            save();
            return;
          }
        }
        const priorStatus=s.sync.status,priorDetail=s.detail;
        const next=nextPrices(a,batch);
        if(!next){
          if(priorStatus!==s.sync.status||priorDetail!==s.detail)save();
          return;
        }
        check(next);
        if(next.trades.length>a.trades.length)set('撮合完成','新增 '+(next.trades.length-a.trades.length)+' 笔模拟成交。');
        if(pendingDecision)guardedScan(next,true);
        else if(wasWaiting&&s.status==='等待行情')set('行情已恢复',single?'已接收腾讯单源报价，等待下次策略扫描。':'已接收双源报价，等待下次策略扫描。');
        if(wasWaiting||pendingDecision||next.trades.length!==a.trades.length)save();
      }catch(e){
        try{stop(desk.status(),e.message);save();}catch(f){fault=f.message;}
      }
    }
    function tick() {
      if(fault || !s.running || Date.parse(s.nextScanAt)>+now())return;
      try {guardedScan(desk.status());save();}
      catch(e) {s.running=false;s.autoBuy=false;s.autoSell=false;s.nextScanAt=null;fault=e.message;}
    }
    return {view,action,tick,subscription,receive,dispose:()=>desk.dispose()};
  }
  const lanes=Object.fromEntries(modes.map(mode=>[mode,createLane(mode)]));
  const status=()=>({lanes:Object.fromEntries(modes.map(m=>[m,lanes[m].view()])),source:binding(),brokerExecutionAllowed:false});
  const tick=()=>{modes.forEach(m=>lanes[m].tick());return pump.pulse(Object.values(lanes));};
  const timer=timers?setInterval(tick,1000):null;
  timer?.unref?.();
  return {status,tick,catalog:flow.catalog,action(body){
    if(!modes.includes(body?.mode))throw Error('请选择策略或 AI 模拟账户');
    lanes[body.mode].action(body);
    return status();
  },dispose(){pump.dispose();if(timer)clearInterval(timer);for(const mode of modes)lanes[mode].dispose();}};
}
