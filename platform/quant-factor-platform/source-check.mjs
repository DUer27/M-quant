import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { chinaSlot } from './market-data.mjs';

export function createSourceCheck({ projectRoot, python, execute = promisify(execFile), now = () => new Date() }) {
  const receipt = join(projectRoot, 'outputs/live-market-data/source-check/latest.json');
  const script = join(projectRoot, 'tools/check_collection_sources.py');
  let running = null, failure = '';

  function status(version) {
    const clock = now();
    let report = null, error = '';
    try {
      const saved = JSON.parse(readFileSync(receipt, 'utf8'));
      if (saved?.schema !== 'collection.source-check.v1' || !saved.providers ||
          !Number.isFinite(Date.parse(saved.finished_at)) || !Number.isFinite(Date.parse(saved.started_at)) ||
          !Number.isFinite(saved.retry_at)) throw new Error();
      report = saved;
    } catch (e) {
      if (e.code !== 'ENOENT') error = '上次检查记录无法读取，请重新检查。';
    }
    let stale = '';
    if (report) {
      const start = new Date(report.started_at);
      if (report.library_version !== version) stale = '股票范围已更改';
      else if ([report.daily_cutoff, '09:30', '11:30', '13:00', '15:00'].some(cutoff =>
        chinaSlot(clock, cutoff) !== chinaSlot(start, cutoff))) stale = '交易时段已变化';
      else if (clock < start || clock - Date.parse(report.finished_at) > 300000) stale = '检查已超过 5 分钟或系统时间已变化';
    }
    return { active: Boolean(running), report, stale, error: failure || error,
      retry_seconds: Math.max(0, Math.ceil((report?.retry_at || 0) - clock.getTime() / 1000)) };
  }

  async function check() {
    failure = '';
    try {
      await execute(python, [script], { cwd: projectRoot, windowsHide: true, timeout: 55000, maxBuffer: 65536 });
    } catch (e) {
      failure = e.killed ? '检查超时，请稍后重试。'
        : e.code === 'ENOENT' || e.stderr?.includes('ModuleNotFoundError') ? '请检查 Python 环境和 requirements-market-data.txt 依赖。'
        : '本次检查未完成，请核对本机采集配置和检查任务状态。';
    }
  }

  async function run(version) {
    if (!running && !status(version).retry_seconds) {
      running = check().finally(() => { running = null; });
    }
    await running;
  }
  return { status, run };
}
