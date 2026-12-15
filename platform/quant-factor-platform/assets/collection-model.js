export const collectionSections={overview:['overview'],config:['stocks','sources','plans','directory'],tasks:['daily','intraday','history','manual','finance','records'],assets:['warehouse','inventory','publication'],quality:['daily','minute','gaps','validation'],charts:['charts','quotes'],sharing:['status']};
export const legacyCollectionRoutes={stocks:{view:'config',section:'stocks'},sources:{view:'config',section:'sources'},history:{view:'assets',section:'inventory'},monitor:{view:'tasks',section:'intraday'},daily:{view:'tasks',section:'daily'},'market-center':{view:'config',section:'directory'}};
export const collectionCount=value=>Number.isSafeInteger(value)&&value>=0?value.toLocaleString('zh-CN'):'—';
export function collectionIssueKind(row,target){
  if(row.conflicts?.length)return '来源差异';
  if(row.state==='failed')return '请求或读取失败';
  if(row.data_date&&target&&row.data_date<target)return '日期缺口';
  if(row.field_complete===false)return '字段待核验';
  if(row.provider_errors?.length)return '来源待核验';
  return '待核验';
}
export function collectionDailyView(status={}){
  const taskRunning=status.running||['running','preparing'].includes(status.state),saved=status.last_completed;
  const usingSaved=!!(saved&&saved.run_id!==status.run_id&&(['running','preparing','interrupted','failed','paused','not_started'].includes(status.state)||saved.checked_date>(status.checked_date||'')));
  const displayed=usingSaved?saved:status,coverage=displayed.coverage||{},running=!usingSaved&&taskRunning;
  const target=status.expected_date||null,checked=running?target:displayed.checked_date||target;
  return {target,checked,coverage,running,previous:!!(target&&checked&&target!==checked&&!running),
    usingSaved,taskRunning,taskState:status.state,taskCoverage:status.coverage||{},issues:displayed.recent_failures||[],
    state:({ready:'最近轮次已通过',partial:'部分记录待核验',running:'核验中',preparing:'准备中',stale:'等待目标交易日更新',failed:'任务失败',paused:'已暂停',interrupted:'等待恢复',not_started:'尚未运行'})[displayed.state]||'状态待确认',
    pool:status.expansion?.pool_size??status.stage_size,published:status.expansion?.published_size,publishedDate:status.expansion?.published_target,
    fresh:coverage.fresh,total:coverage.total,held:(Number.isSafeInteger(coverage.stale)&&Number.isSafeInteger(coverage.failed))?coverage.stale+coverage.failed:null};
}
