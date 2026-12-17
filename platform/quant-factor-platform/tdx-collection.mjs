import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

const localHelp = '请在运行采集服务的电脑上启动并登录通达信官方客户端，确认本机 TQ 接口 127.0.0.1:17709 已开启。';

function localFailure(report) {
  if (report?.error) return report.error;
  const checks = (report?.attempts || []).flatMap(attempt => attempt.checks || []);
  // Older reports only recorded Python exception types for each RPC call.
  if (checks.length && checks.every(check => !check.ok && check.error_type === 'ConnectionError')) {
    return '无法连接通达信。' + localHelp;
  }
  return null;
}

export function createTdxCollection({ projectRoot, platformRoot, python, sourceCatalog, transport = 'pytdx', configFile = 'tdx-trial.json', now = () => new Date(), spawnProcess = spawn, setTimer = setTimeout, clearTimer = clearTimeout }) {
  if (!['pytdx','tq_local_http'].includes(transport)) throw new Error('通达信接入类型无效');
  const runtime = join(projectRoot, 'outputs/live-market-data', transport === 'tq_local_http' ? 'tdx-local' : 'tdx-trial');
  const controlPath = join(runtime, 'control.json'), resultPath = join(runtime, 'latest.json');
  const read = path => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) : null;
  const atomic = (path, data) => {
    mkdirSync(runtime, { recursive: true }); const temp = path + '.' + randomUUID() + '.tmp';
    writeFileSync(temp, JSON.stringify(data, null, 2), 'utf8'); renameSync(temp, path);
  };
  let active = null;
  const aligned = (result, catalog) => result && Array.isArray(result.stocks) && (transport === 'pytdx' ? !result.transport || result.transport === 'pytdx' : result.transport === transport) && result.source_revision === catalog.revision && result.pool_version === catalog.library_version &&
    JSON.stringify(result.stocks.map(stock => stock.code)) === JSON.stringify(catalog.tdx_codes);
  function status() {
    const catalog = sourceCatalog.status();
    let control, result, cached;
    try { control = read(controlPath); result = read(resultPath); cached = read(join(runtime, 'last-sample.json')); }
    catch (error) { return { state: 'failed', active: false, automatic_enabled: false, error: '本地通达信记录无法读取：' + error.message, report: null }; }
    const age = control ? (now() - Date.parse(control.started_at)) / 1000 : Infinity;
    const waiting = !!active || control?.state === 'running' && age >= 0 && age < 45;
    const matchingRun = !control || result?.request_id === control.request_id;
    const report = matchingRun ? result : null;
    const current = !!aligned(report, catalog);
    const local = transport === 'tq_local_http';
    const missingDaily = local && report?.state === 'sample_available' && report.capabilities?.daily !== 'available';
    const state = waiting ? 'running' : control?.state === 'failed' ? 'failed' : control?.state === 'running' || report?.state === 'running' ? 'interrupted'
      : report && !current ? 'configuration_changed' : missingDaily ? 'partial' : report?.state || 'not_started';
    const error = active?.error || control?.error || (local && current && state === 'failed' ? localFailure(report) : null);
    const compact = value => value ? { ...value, attempts: (value.attempts || []).map(attempt => ({ ...attempt,
      checks: (attempt.checks || []).map(({ raw, ...check }) => check) })) } : null;
    return { state, transport, active: waiting, automatic_enabled: false, current_config: current, error,
      report: compact(report), cached_sample: !waiting && state !== 'sample_available' && (!cached?.run_id || cached.run_id !== report?.run_id) && aligned(cached, catalog) ? compact(cached) : null,
      can_start: !waiting && (!control || age >= 60), next_start_at: control ? new Date(Date.parse(control.started_at) + 60000).toISOString() : null,
      note: local ? (state === 'not_started' ? localHelp : '本机 TQ 接口 127.0.0.1:17709。') + ' 仅手动读取报价、日线和分钟样本，各项权限独立检查。' : '手动独立取数，每次最多3站/3股，整轮最多45秒；失败保留证据，不替换原行情，不开启自动采集。' };
  }
  function start({ expected_revision, expected_library_version } = {}) {
    const catalog = sourceCatalog.status();
    if (catalog.revision !== expected_revision || catalog.library_version !== expected_library_version) throw new Error('来源或股票库版本已变化，请重新加载后取数');
    if (catalog.unresolved_codes.length) throw new Error('通达信名单存在库外股票，请先修复名单');
    const previous = status();
    if (!previous.can_start) return { accepted: false, reason: previous.active ? '通达信取数仍在进行' : '每轮至少间隔60秒，请稍后重试' };
    const config = read(join(platformRoot, 'config', configFile));
    if (!config) throw new Error('通达信试验站点配置缺失');
    const requestId = randomUUID(), started = now().toISOString();
    const snapshot = { ...config, transport, request_id: requestId, source_revision: catalog.revision, pool_version: catalog.library_version,
      stocks: catalog.tdx_codes.map(code => { const stock = catalog.stocks.find(row => row.code === code); return { code, name: stock.name }; }) };
    const path = join(runtime, 'snapshot-' + requestId + '.json');
    atomic(path, snapshot);
    const control = { request_id: requestId, state: 'running', started_at: started, source_revision: catalog.revision, pool_version: catalog.library_version, error: null };
    atomic(controlPath, control);
    const task = { child: null, timer: null, error: null }; active = task;
    const finish = code => {
      if (active !== task) return;
      clearTimer(task.timer);
      let result;
      try { result = read(resultPath); } catch { /* The failure is recorded below. */ }
      const complete = result?.request_id === requestId && result.state !== 'running';
      control.state = code === 0 && complete && !task.error ? 'completed' : 'failed';
      control.error = task.error || (control.state === 'failed' ? '本轮未生成完整的通达信结果，请查看失败记录' : null);
      control.finished_at = now().toISOString(); atomic(controlPath, control); active = null;
    };
    try {
      const child = spawnProcess(python, [join(projectRoot, 'tools', transport === 'tq_local_http' ? 'tq_local_probe.py' : 'tdx_probe.py'), '--snapshot', path, '--runtime', runtime],
        { cwd: projectRoot, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      task.child = child; let errorText = '';
      child.stderr?.on('data', chunk => { errorText = (errorText + chunk.toString()).slice(-1000); });
      child.once('error', error => { task.error = '启动通达信采集失败：' + error.message; finish(1); });
      child.once('close', code => { if (code && !task.error) task.error = '通达信采集进程异常退出' + (errorText.includes('ModuleNotFoundError') ? '：请安装requirements-market-data.txt依赖' : '，请检查本机Python环境或结果文件'); finish(code); });
      task.timer = setTimer(() => { if (active === task) { task.error = '通达信取数超过45秒，已请求终止；本轮数据不计成功'; child.kill(); } }, 45000);
      task.timer?.unref?.();
      return { accepted: true, request_id: requestId, reason: '已开始独立通达信取数；结果将在数据来源页显示' };
    } catch (error) { task.error = error.message; finish(1); return { accepted: false, reason: '通达信采集启动失败：' + error.message }; }
  }
  function enrich(catalog) {
    const collection = status();
    return { ...catalog, tdx_collection: collection, categories: catalog.categories.map(category => category.id === 'tdx'
      ? { ...category, name: transport === 'tq_local_http' ? '通达信 · 官方客户端TQ' : category.name,
          providers: transport === 'tq_local_http' ? ['tdx.local.quote','tdx.local.daily','tdx.local.minute'] : category.providers,
          capabilities: collection.current_config && ['partial', 'sample_available', 'failed'].includes(collection.state)
            && (collection.state !== 'failed' || collection.report?.state === 'failed') ? collection.report?.capabilities || {} : {},
          state: collection.state, note: collection.error || collection.note, enabled: false } : category) };
  }
  return { start, status, enrich };
}
