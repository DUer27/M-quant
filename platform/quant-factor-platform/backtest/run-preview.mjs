const finite=Number.isFinite;
const isDate=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value));

// 仅保留当前任务的逐日展示状态；不写入job.json，不替代正式报告。
export function createRunPreview({runId}={}){
  const series=[];let peak=1,excessPeak=1,strategy=null,processed=0,total=0;
  function point(row,isInitial=false){
    const benchmarkNav=finite(row.benchmarkNav)&&row.benchmarkNav>0?row.benchmarkNav:null;
    const excessNav=benchmarkNav===null?null:row.nav/benchmarkNav;
    peak=Math.max(peak,row.nav);if(excessNav!==null)excessPeak=Math.max(excessPeak,excessNav);
    return {date:row.date,isInitial,nav:row.nav,benchmarkNav,excessNav,drawdown:Math.max(0,1-row.nav/peak),
      excessDrawdown:excessNav===null?null:Math.max(0,1-excessNav/excessPeak),
      ...Object.fromEntries(['cash','marketValue','dividendsReceivable','equity','holdingsCount','fillCount','fillsToday']
        .filter(key=>finite(row[key])).map(key=>[key,row[key]]))};
  }
  return {
    receive(progress={}){
      const {day,initial,strategy:currentStrategy,...status}=progress;
      if(!day||!isDate(day.date)||!finite(day.nav)||day.nav<0||!Number.isInteger(status.processed)
        ||status.processed!==processed+1||!Number.isInteger(status.total)||status.total<status.processed)return status;
      if(!series.length){
        if(!initial||!isDate(initial.date)||initial.date>=day.date||initial.nav!==1)return status;
        series.push(point(initial,true));strategy=currentStrategy;
      }
      if(day.date<=series.at(-1).date)return status;
      series.push(point(day));processed=status.processed;total=status.total;return status;
    },
    attach(job){
      if(!series.length||!['running','queued','cancelling'].includes(job.status))return job;
      return {...job,preview:{schema:'backtest-live-preview.v1',runId,provisional:true,strategy,
        name:strategy?.name||'策略回测',observations:processed,total,asOf:series.at(-1).date,
        series:series.map(row=>({...row})),provenance:{source:'strategy_execution',sourceName:'运行中逐日账户状态，尚非最终回测结果'}}};
    },
  };
}
