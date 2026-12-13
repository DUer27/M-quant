import {chinaTime} from './market-data.js';

export function applyCollectionFocus(root,sealed){
  if(typeof sealed!=='boolean')return;
  root?.classList?.toggle?.('intraday-open',!sealed);
  const copy={
    intro:sealed?'日K获取与核验；分钟自动采集已封存，已保存行情可查看。':'日K与分钟采集分别运行。先配置股票和计划，再查看采集结果与分钟图。',
    'stock-title':'股票范围 · 日K优先与分钟采集',
    'stock-note':sealed?'日K优先自选控制核验顺序；分钟配置封存保留。':'日K优先自选控制核验顺序；报价、分钟和核查勾选决定盘中采集范围。',
    'stock-help':sealed?'分钟配置当前只读。':'分钟需先启用报价；核查需先启用分钟。保存后下一轮生效。',
    'stock-plan':sealed?'分钟与报价配置（已封存）':'分钟与报价配置',
  };
  for(const [name,text]of Object.entries(copy)){const node=root?.querySelector?.(`[data-collection-copy="${name}"]`);if(node)node.textContent=text;}
}

export function collectionIntradayView(status={}){
  const lane=status.lanes?.minute||{},minutes=status.minutes||[],total=status.minute_codes?.length??lane.total??0;
  const dates=[...new Set(minutes.map(m=>m.data?.source_time?.slice(0,10)).filter(Boolean))].sort();
  const next=status.scheduler?.waiting_for_session?status.scheduler.next_session_at:lane.next_start_at;
  const running=lane.state==='running',sealed=status.automation_sealed===true;
  return {
    state:sealed?'分钟采集已封存':running?'分钟数据采集中':!status.automatic_enabled?'分钟自动采集已暂停':status.scheduler?.waiting_for_session?'分钟自动采集已开启 · 等待开盘':'分钟自动采集已开启',
    summary:`分钟池 ${total}只 · 最近取得 ${lane.coverage??minutes.filter(m=>m.current_ok).length}/${total}只 · 目标 ${lane.target_seconds||60}秒/轮`,
    dates:dates.length?'已保存分钟数据日 '+(dates.length===1?dates[0]:dates[0]+'—'+dates.at(-1)):'尚无已保存的分钟数据',
    schedule:sealed?'解除封存后才可启用自动采集。':!status.automatic_enabled?'可在自动计划中启用。':running?'本轮运行中，结束后安排下一轮。':next?'下次采集 '+chinaTime(next)+'（北京时间）':'等待后台确认下一轮时间。',
  };
}

export function renderCollectionIntraday(root,status){
  applyCollectionFocus(root,status.automation_sealed);
  const view=collectionIntradayView(status);
  const link=status.strategy_collection;
  if(link?.enabled){
    view.summary+=' · '+(link.accountName||link.strategyId||'策略账户')+' · 股票池随账户更新';
    if(!link.ready){view.state='策略采集等待有效账户';view.schedule=link.reason;}
    const note=root?.querySelector?.('[data-collection-copy="stock-note"]');
    if(note)note.textContent='报价和分钟正在跟随策略股票池（'+link.targetCount+'只），下一轮使用最新账户名单。手选配置保留，关闭策略跟随后恢复；全市场日K范围继续独立运行。';
  }
  for(const name of ['state','summary','dates','schedule']){
    const node=root?.querySelector?.(`[data-workspace="intraday-${name}"]`);if(node)node.textContent=view[name];
  }
  return view;
}
