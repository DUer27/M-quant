const running = new Set(['queued', 'running', 'cancelling']);
const superseded = () => Object.assign(Error('已有更新的回测请求，本次待启动请求已中断'), {
  status: 409, code: 'BACKTEST_REQUEST_SUPERSEDED',
});
export const REPLACEMENT_REASON = '已开始新回测，旧任务自动中断；未发布部分结果';

/** 所有回测入口共享：先等待旧工作进程退出，再启动最新请求。 */
export function createBacktestRunCoordinator() {
  let current = null, revision = 0, tail = Promise.resolve();
  function enqueue(action) {
    const result = tail.then(action);
    tail = result.catch(() => {});
    return result;
  }
  function start({create, get, cancel, afterRunId}) {
    // 批量回测的后续项只能接续自己的上一项，不能抢回已让给新回测的执行权。
    if (afterRunId && (current?.id !== afterRunId || current.revision !== revision)) return Promise.reject(superseded());
    const token = ++revision;
    return enqueue(async () => {
      if (token !== revision) throw superseded();
      const previous = current;
      let replacedRunId = null;
      if (previous) {
        let job;
        try { job = previous.get(previous.id); }
        catch (error) { if (error.status !== 404) throw error; }
        if (job && running.has(job.status)) {
          await previous.cancel(previous.id, {reason: REPLACEMENT_REASON, code: 'BACKTEST_REPLACED'});
          replacedRunId = previous.id;
        }
        current = null;
      }
      if (token !== revision) throw superseded();
      let job;
      try { job = await create(); }
      catch (error) {
        // 同一批次的输入异常没有创建新任务；允许它继续接续上一个真实任务。
        // 新的独立请求仍撤销旧批次，即使该独立请求本身失败。
        if (afterRunId && previous?.id === afterRunId && token === revision) current = {...previous,revision:token};
        throw error;
      }
      current = {id: job.runId || job.id, get, cancel, revision: token};
      return replacedRunId ? {...job, replacedRunId} : job;
    });
  }
  // 手动取消也进入同一队列，避免“仍在退出”的旧任务与新任务重叠。
  function cancel(id, stop) {
    return enqueue(async () => {
      const result = await stop(id);
      if (current?.id === id) current = null;
      return result;
    });
  }
  return {start, cancel};
}
