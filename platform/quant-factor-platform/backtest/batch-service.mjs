import {DatabaseSync} from 'node:sqlite';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';

const active=new Set(['queued','running','cancelling']);
const fail=(message,code='BATCH_INVALID',status=400)=>Object.assign(Error(message),{code,status});

// 全部策略独立并行，队列与逐项收据先提交SQLite；浏览器只观察。
export function createBacktestBatchService({projectRoot,buildItems,start,get,cancel,archive,interval=1000,autoSchedule=true,concurrency}={}){
  const limit=concurrency===undefined?200:Number(concurrency);
  if(!Number.isInteger(limit)||limit<1||limit>200)throw fail('服务器并发数必须为1至200的整数','BATCH_CONCURRENCY_INVALID');
  const directory=join(projectRoot,'outputs/backtest-batches');mkdirSync(directory,{recursive:true});
  const file=join(directory,'queue.sqlite'),db=new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  db.close();
  // 每次同步读写后释放句柄，避免Windows下服务关闭/测试清理时遗留SQLite文件锁。
  const using=action=>{const connection=new DatabaseSync(file);try{connection.exec('PRAGMA synchronous=FULL');return action(connection);}finally{connection.close();}};
  let timer=null,pumping=null,closed=false;
  const save=batch=>{batch.updatedAt=new Date().toISOString();using(db=>db.prepare('INSERT OR REPLACE INTO batches VALUES (?,?)').run(batch.batchId,JSON.stringify(batch)));return batch;};
  const list=()=>using(db=>db.prepare('SELECT body FROM batches ORDER BY rowid DESC LIMIT 100').all()).map(row=>JSON.parse(row.body));
  function read(id){const row=using(db=>db.prepare('SELECT body FROM batches WHERE id=?').get(id));if(!row)throw fail('批量任务不存在','BATCH_NOT_FOUND',404);return JSON.parse(row.body);}
  // 重启不自动启动昂贵回测。未完成项与runId保留，可显式继续；已经成功的任务只补归档。
  for(const batch of list())if(active.has(batch.status)){batch.status='paused';batch.pauseCode='SERVICE_RESTARTED';batch.message='服务重启，批量队列已保留；点击继续后核对原任务状态并接续待运行项';save(batch);}
  function schedule(){if(closed||!autoSchedule||timer)return;timer=setTimeout(()=>{timer=null;tick().catch(()=>{});},interval);timer.unref?.();}
  function pause(code='BATCH_PAUSED'){
    for(const batch of list())if(active.has(batch.status)){batch.status='paused';batch.pauseCode=code;save(batch);}
  }
  function create(input){
    if(list().some(batch=>active.has(batch.status)))throw fail('已有批量队列运行中，请先取消或等待完成','BATCH_BUSY',409);
    const cap=input?.maxConcurrency;
    if(cap!==undefined&&(!Number.isInteger(cap)||cap<1||cap>200))throw fail('批次并发上限必须为1至200的整数','BATCH_CONCURRENCY_INVALID');
    const items=buildItems(input);
    if(!Array.isArray(items)||!items.length)throw fail('请选择至少一条策略');
    const batch=save({schema:'mquant-backtest-batch.v2',mode:'parallel',concurrency:Math.min(limit,cap??limit,items.length),
      ...(cap===undefined?{}:{maxConcurrency:cap}),batchId:randomUUID(),status:'queued',createdAt:new Date().toISOString(),
      items:items.map((item,index)=>({...item,index,status:'pending',attempts:0})),requestedRange:input.config?.period});
    schedule();return batch;
  }
  function resume(id){
    const batch=read(id);if(batch.status!=='paused'&&!(batch.status==='completed_with_errors'&&batch.items.some(item=>item.status==='archive_pending')))throw fail('仅暂停批次或待补归档批次可以继续','BATCH_NOT_PAUSED',409);
    if(list().some(other=>other.batchId!==id&&active.has(other.status)))throw fail('已有其他批次运行中','BATCH_BUSY',409);
    for(const item of batch.items)if(item.status==='archive_pending')item.status='running';
    batch.status='queued';batch.mode='parallel';batch.concurrency=Math.min(limit,batch.maxConcurrency??limit,batch.items.length);delete batch.pauseCode;delete batch.previousRunId;save(batch);schedule();return batch;
  }
  async function stop(id){
    const batch=read(id);if(!active.has(batch.status)&&batch.status!=='paused')return batch;
    batch.status='cancelling';save(batch);
    const results=await Promise.allSettled(batch.items.filter(item=>item.status==='running'&&item.runId).map(async item=>{
      await cancel(item.runId);update(id,item.index,live=>{live.status='cancelled';});
    }));
    const latest=read(id),errors=results.filter(result=>result.status==='rejected');
    latest.status=errors.length?'paused':'cancelled';
    if(errors.length){latest.pauseCode='BATCH_CANCEL_FAILED';latest.message=errors.map(result=>result.reason.message).join('；');}
    save(latest);
    return read(id);
  }
  function update(id,index,action){const latest=read(id);action(latest.items[index],latest);return save(latest);}
  async function processItem(id,index){
    const batch=read(id),item=batch.items[index];
    if(!['queued','running'].includes(batch.status))return;
    try{
      if(item.status==='dispatching'&&!item.runId){
        // 进程可能在创建任务后、写入runId前退出。不能自动重复创建一笔未知任务。
        update(id,index,(live,latest)=>{live.status='interrupted';live.errorCode='BATCH_DISPATCH_UNCERTAIN';live.error='启动时进程中断，无法确认原任务身份；须核对运行记录后单独重试';latest.status='paused';latest.pauseCode=live.errorCode;});return;
      }
      if(!item.runId){
        update(id,index,live=>{live.status='dispatching';live.attempts++;});
        const job=await start(item.config,item);
        const latest=update(id,index,live=>{live.runId=job.runId;live.engine=job.engine;live.status='running';});
        if(!['queued','running'].includes(latest.status)){
          await cancel(job.runId);update(id,index,live=>{live.status='cancelled';});
        }
        return;
      }
      const job=await get(item.runId);if(active.has(job.status)){update(id,index,live=>{live.progress=job.progress;});return;}
      if(!['queued','running'].includes(read(id).status))return;
      if(job.status==='interrupted'){
        // 明确的重启中断可在用户继续后从头重算此项；保留旧runId供审计。
        update(id,index,live=>{live.previousAttempts=[...(live.previousAttempts||[]),{runId:live.runId,status:job.status,error:job.error}];live.status='pending';delete live.runId;});return;
      }
      const result={status:job.status,error:job.error,errorCode:job.errorCode};
      if(job.status==='succeeded'){
        try{const receipt=await archive(job);if(!receipt?.id)throw Error('结果数据库未确认保存');result.database=receipt;}
        catch(error){result.status='archive_pending';result.error=error.message;result.errorCode='RESULT_ARCHIVE_PENDING';}
      }
      update(id,index,live=>Object.assign(live,result));
    }catch(error){
      // 读取状态失败不能假定计算失败并启动下一策略；保留runId以便恢复。
      update(id,index,(live,latest)=>{
        if(live.runId){if(latest.status!=='cancelled'){latest.status='paused';latest.pauseCode='RUN_STATUS_UNAVAILABLE';}live.error=error.message;}
        else{live.status='failed';live.error=error.message;live.errorCode=error.code||'BACKTEST_START_FAILED';}
      });
    }
  }
  async function pump(){
    const batch=list().find(batch=>['queued','running'].includes(batch.status));if(!batch)return;
    batch.status='running';save(batch);
    // 先并发读取每个已启动任务，再填满所有空槽；一项失败不能挡住同批其他策略。
    const checks=await Promise.allSettled(batch.items.filter(item=>['running','dispatching'].includes(item.status)).map(item=>processItem(batch.batchId,item.index)));
    for(const result of checks)if(result.status==='rejected')throw result.reason;
    let latest=read(batch.batchId);if(!['queued','running'].includes(latest.status))return;
    const occupied=latest.items.filter(item=>['running','dispatching'].includes(item.status)).length;
    const pending=latest.items.filter(item=>item.status==='pending').slice(0,Math.max(0,(latest.concurrency||limit)-occupied));
    const starts=await Promise.allSettled(pending.map(item=>processItem(batch.batchId,item.index)));
    for(const result of starts)if(result.status==='rejected')throw result.reason;
    latest=read(batch.batchId);if(!['queued','running'].includes(latest.status))return;
    if(!latest.items.some(item=>['pending','running','dispatching'].includes(item.status))){latest.status=latest.items.every(item=>item.status==='succeeded')?'succeeded':'completed_with_errors';save(latest);}
  }
  function tick(){if(closed)return Promise.resolve();if(pumping)return pumping;pumping=pump().finally(()=>{pumping=null;if(!closed&&list().some(batch=>active.has(batch.status)))schedule();});return pumping;}
  async function close(){closed=true;clearTimeout(timer);if(pumping)await pumping;}
  return {create,list,get:read,resume,cancel:stop,pause,tick,close};
}
