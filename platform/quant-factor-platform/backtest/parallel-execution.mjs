const running=new Set(['queued','running','cancelling']);

// 每条批量策略持有独立执行服务/Worker/账户；共用磁盘数据与结果库，不复用单任务active槽位。
export function createParallelProjectExecution({execution,createLane}){
  const owners=new Map();
  function prune(){for(const [id,lane] of owners)if(lane.isActive?!lane.isActive(id):!running.has(lane.get(id).status))owners.delete(id);}
  function activeRunIds(){prune();return [...owners.keys()];}
  function get(id){const lane=owners.get(id);return (lane||execution).get(id);}
  function createConcurrent(config,options={}){
    prune();const lane=createLane(),job=lane.create(config,options);
    owners.set(job.runId,lane);return job;
  }
  return {...execution,createConcurrent,activeRunIds,get,
    spec:()=>{const spec=execution.spec(),ids=activeRunIds();return {...spec,activeRunId:spec.activeRunId||ids[0]||null,parallelRunIds:ids};},
    cancel:(id,options)=>(owners.get(id)||execution).cancel(id,options),
    result:id=>(owners.get(id)||execution).result(id),
    summary:id=>(owners.get(id)||execution).summary(id),
    resultFile:id=>(owners.get(id)||execution).resultFile(id),
    owns:id=>owners.has(id),
  };
}
