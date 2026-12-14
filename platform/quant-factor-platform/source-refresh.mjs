// Shared actions for the collection page and paper terminal. Sources remain separate.
export function createSourceRefresh({library, sourceCatalog, tdx, tdxHistory, intraday, daily, independentDaily, market,allMarketData=null,bundledHistory=null,bundledAshare2026=null,strategyCollection=()=>null}) {
  const ids=['strategy-collection','a-share-unified','tdx-history','tdx','sina','sina-daily','network','history'];
  function options() {
    const lib=library();let catalog,tdxError=null;try{catalog=sourceCatalog.status();}catch(e){catalog={revision:null,tdx_codes:[]};tdxError='通达信分类配置不可用，请核查配置；公网历史来源仍可使用';}
    const strategy=strategyCollection()?.status();
    return {pool_version:lib.version,source_revision:catalog.revision,tdx_error:tdxError,bundled_history:bundledHistory,bundled_a_share_2026:bundledAshare2026,sources:[
      ...(strategy?[{id:'strategy-collection',name:'采集中心 · 跟随策略股票池',group:'public',count:strategy.targetCount,enabled:strategy.enabled,ready:strategy.ready,accountId:strategy.accountId,poolRevision:strategy.poolRevision,note:strategy.reason||strategy.note}]:[]),
      ...(allMarketData?[{id:'a-share-unified',name:'全A合并行情 · 日K采集与模拟盘',group:'public',history_replay:true,count:allMarketData.status().stage_size,note:'获取当前阶段日K，核验后自动发布到模拟盘；按股票和交易日合并，重复记录复用，已有模拟账户使用各自的固定快照。'}]:[]),
      {id:'tdx-history',name:'通达信 · 历史日线',count:lib.stocks.filter(s=>s.daily).length,note:'定向下载后读取，每股目标250根；不复权。'},
      {id:'tdx',name:'通达信 · 报价/权限试验',count:catalog.tdx_codes.length,note:'保留官方本地接口；分钟按实际权限返回，源时刻未知不用于实时成交。'},
      {id:'sina-daily',name:'新浪独立历史日线 · 不复权',group:'public',history_replay:true,count:lib.stocks.filter(s=>s.daily||s.quote).length,note:'无需通达信。覆盖已选日线及报价股票，独立下载今天之前最多250根日线；可新建历史账户，不使用前复权观察缓存。'},
      {id:'sina',name:'新浪综合 · 分时与全周期K线',count:lib.stocks.filter(s=>s.quote||s.daily).length,targets:{quotes:lib.stocks.filter(s=>s.quote).length,minutes:lib.stocks.filter(s=>s.minute).length,daily:lib.stocks.filter(s=>s.daily).length},note:`配置报价${lib.stocks.filter(s=>s.quote).length}只、自动分钟${lib.stocks.filter(s=>s.minute).length}只、基础日线${lib.stocks.filter(s=>s.daily).length}只；可同时展示已补采的今日分钟和新浪独立日线。新增报价不自动扩大分钟下载；长周期优先原前复权，缺少时读取明确标注的不复权日线。`}]};
  }
  function status(source) {
    if(!ids.includes(source))throw Error('不支持的数据来源');
    if(source==='strategy-collection'){
      const binding=strategyCollection()?.status();if(!binding)throw Error('策略采集尚未配置');
      const result=status('network');return {...result,source,strategy_collection:binding};
    }
    if(source==='a-share-unified'){
      if(!allMarketData)throw Error('合并日K采集尚未配置');const s=allMarketData.status();
      return {source,active:s.running,state:s.state,can_start:!s.running,run:s.run_id||null,coverage:s.coverage,error:s.state==='failed'?s.message:null,finished_at:s.finished_at||null,paper_publication:s.paper_publication||null};
    }
    if(source==='sina-daily')return independentDaily.status();
    if(source==='sina') {
      const n=status('network'),d=status('history');
      const active=n.active||d.active,failed=[n,d].filter(s=>s.error||s.state==='failed');
      return {source,active,state:active?'running':failed.length===2?'failed':failed.length?'partial':'sample_available',can_start:!active,
        run:JSON.stringify([n.run,d.run]),coverage:{quotes:n.coverage?.quotes??0,minutes:n.coverage?.minutes??0,daily:d.coverage?.completed??0},
        error:failed.map(s=>s.error||s.state).join('；')||null,finished_at:[n.finished_at,d.finished_at].filter(Boolean).sort().at(-1)||null,
        components:{network:n,history:d},note:'报价/分钟与日线分别更新，只有来源时间和覆盖通过检查才算可用；综合视图不用于实时撮合。'};
    }
    if(source==='tdx-history'||source==='tdx') {
      const s=(source==='tdx-history'?tdxHistory:tdx).status();
      return {source,active:!!s.active,state:s.state,can_start:!!s.can_start,run:s.report?.run_id||null,coverage:s.report?.coverage||null,
        error:s.error||null,note:s.note,finished_at:s.report?.finished_at||null};
    }
    if(source==='network') {
      const s=intraday.status({light:true}),lanes=Object.values(s.lanes||{});
      return {source,active:s.state==='running'||lanes.some(l=>l.state==='running'||l.pending),state:s.state,can_start:s.state!=='running',
        run:lanes.map(l=>l.run_id||'').join('|')||s.run_id||null,coverage:s.coverage,error:s.error||null,
        finished_at:lanes.map(l=>l.finished_at).filter(Boolean).sort().at(-1)||s.finished_at||null,note:'请求完成不等于源时间推进；分钟闭合仍待验证。'};
    }
    const s=daily.status();
    return {source,active:daily.isRunning()||s.state==='running',state:s.state,can_start:!daily.isRunning(),run:s.run_id||s.updated_at||null,coverage:s.coverage,
      error:s.state==='failed'?s.message:null,finished_at:s.finished_at||s.updated_at||null,note:'既有网络日线任务，可能含失败补采，耗时取决于股票历史缺口。'};
  }
  function start(body) {
    const cfg=options(),source=body?.source;
    if(!ids.includes(source))throw Error('不支持的数据来源');
    if(body.expected_pool_version!==cfg.pool_version || ['tdx','tdx-history'].includes(source)&&(cfg.source_revision===null||body.expected_source_revision!==cfg.source_revision))throw Error('股票池或来源名单版本变化，请刷新后重试');
    let result;
    if(source==='strategy-collection'){
      const controller=strategyCollection();if(!controller)throw Error('策略采集尚未配置');const binding=controller.check(body);
      if(!binding.enabled)throw Error('请先开启按策略采集');result=intraday.start('manual','both');
    }
    else if(source==='a-share-unified'){if(!allMarketData)throw Error('合并日K采集尚未配置');const started=allMarketData.start();result={...started,reason:started.message};}
    else if(source==='sina-daily')result=independentDaily.start({expected_library_version:cfg.pool_version,codes:body.codes});
    else if(source==='tdx-history')result=tdxHistory.start({expected_library_version:cfg.pool_version});
    else if(source==='tdx')result=tdxHistory.isBusy()?{accepted:false,reason:'通达信日线同步中，请稍后取报价'}:tdx.start({expected_revision:cfg.source_revision,expected_library_version:cfg.pool_version});
    else if(source==='network')result=intraday.start('manual','both');
    else if(source==='sina') {
      const network=intraday.start('manual','both'),history=daily.start();
      result={accepted:!!network.accepted||!!history.accepted,components:{network,history},reason:`报价/分钟：${network.accepted?'已提交':network.reason||'已有任务或冷却'}；日线：${history.accepted?'已提交':history.reason||'已有任务或未接受'}。两类任务分别核对结果。`};
    }
    else result=daily.start();
    return {...result,source,reason:result.reason|| (result.accepted?'已提交取数任务；请等待新轮次并核对来源时间和覆盖':'来源忙或未接受任务'),status:status(source)};
  }
  function data(source,{summary=false}={}) {
    if(!ids.includes(source))throw Error('不支持的数据来源');
    const feed=market.get(source);
    if(!summary || source!=='a-share-unified')return feed;
    // The collection table needs row counts and last prices, never chart arrays.
    return {meta:{...feed.meta,summary:true},symbols:feed.symbols.map(s=>({
      code:s.code,name:s.name,quote:{last:s.quote.last},dailyCount:s.day.length,minuteCount:s.min.length,
      provenance:{sourceDate:s.provenance.sourceDate,sourceTime:s.provenance.sourceTime}
    }))};
  }
  return {options,status,start,data};
}
