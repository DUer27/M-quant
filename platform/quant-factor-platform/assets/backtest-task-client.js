const running=new Set(['queued','running','cancelling']);

export async function archiveBacktestResult(job,save){
  if(job.status!=='succeeded')return null;
  if(job.database?.status==='saved')return job.database;
  const archived=await save({engine:job.engine||'core',runId:job.runId});
  if(!archived?.saved||!archived.id)throw Error('计算已完成，但结果数据库未确认保存');
  return {status:'saved',id:archived.id};
}

// 只重试任务状态查询；结果读取和渲染不允许重新进入运行轮询。
export async function waitForBacktest({readJob,onProgress,isCurrent=()=>true,onReadError=()=>{},
  wait=ms=>new Promise(resolve=>setTimeout(resolve,ms)),interval=1000,maxReadErrors=3}){
  let errors=0;
  while(isCurrent()){
    let job;
    try{job=await readJob();errors=0;}
    catch(error){
      if(!isCurrent())return null;
      errors++;
      onReadError(error,errors);
      if([401,403,404].includes(error.status))throw Error('任务状态读取已停止：'+error.message);
      if(errors>=maxReadErrors)throw Error(`任务状态连续${errors}次读取失败，已停止自动重试；任务可能仍在服务器运行。${error.message}`);
      await wait(interval*errors);continue;
    }
    if(!isCurrent())return null;
    onProgress(job);
    if(!running.has(job.status))return job;
    await wait(interval);
  }
  return null;
}

export function backtestProgressText(job){
  if(job.status==='succeeded')return '计算完成，正在读取已保存结果…';
  const phase=job.progress?.phase;
  if(phase==='verifying_snapshot')return '正在校验数据库完整性，完成后自动缓存…';
  if(phase==='loading_verified_data')return '正在复用已核验数据，跳过重复全量扫描…';
  if(phase==='waiting_for_validation')return '正在等待共用数据核验完成，随后复用检查结果…';
  if(phase==='auditing'&&job.progress.stage==='market')return `共用行情核验 · ${job.progress.processed||0}/${job.progress.total||0}个交易日`;
  if(phase==='auditing'&&job.progress.stage==='factors')return `策略因子核验 · ${job.progress.processed||0}/${job.progress.total||0}个交易日`;
  const title=phase==='auditing'?'数据核验':phase==='saving'?'正在保存报告':phase==='reporting'?'正在汇总统计':'正在计算';
  return `${title} · ${job.progress?.processed||0}/${job.progress?.total||0}个交易日${job.progress?.date?' · '+job.progress.date:''}${job.error?' · '+job.error:''}`;
}
