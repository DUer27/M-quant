import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { investorResearchSchema, normalizePlan, planIdea } from './investor-research-plan.mjs';

const prefix = '/investor-research-api';
const workerPath = fileURLToPath(new URL('../../tools/investor_research.py', import.meta.url));
const bodyLimit = 32 * 1024;
const reportLimit = 16 * 1024 * 1024;
const hashPattern = /^[a-f0-9]{64}$/;
const idPattern = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const isJobId = new RegExp(`^${idPattern}$`);
const runRoute = new RegExp(`^/runs/(${idPattern})(/download)?$`);
const utf8 = new TextDecoder('utf-8', { fatal: true });
let currentOperation = null;

function failure(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function invalid(message) {
  return failure(400, 'INVALID_REQUEST', message);
}

function workerFailure(message) {
  return failure(503, 'WORKER_UNAVAILABLE', message);
}

function dataChanged() {
  return failure(409, 'DATA_CHANGED', '日线快照或交易日历已变化，请重新预检并确认本轮数据。');
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function requestBody(req, allowed) {
  const origin = req.headers.origin;
  if (origin !== undefined) {
    const protocol = req.socket.encrypted ? 'https:' : 'http:';
    const expectedOrigin = URL.parse(`${protocol}//${req.headers.host ?? ''}`)?.origin;
    if (origin !== expectedOrigin) {
      throw failure(403, 'ORIGIN_NOT_ALLOWED', '只允许本平台页面提交策略研究。');
    }
  }
  const mediaType = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw failure(415, 'UNSUPPORTED_MEDIA_TYPE', '请使用 JSON 提交策略研究。');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > bodyLimit) {
      req.resume();
      throw failure(413, 'REQUEST_TOO_LARGE', '研究请求太大，请缩短想法后重试。');
    }
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(utf8.decode(Buffer.concat(chunks)));
  } catch {
    throw invalid('请求须为有效的JSON对象。');
  }
  if (!isRecord(body) || Object.keys(body).some((key) => !allowed.includes(key))) {
    throw invalid('请求含有不支持的字段或格式。');
  }
  return body;
}

function callPython(pythonExecutable, input, registerWorker) {
  return new Promise((respond, reject) => {
    const child = spawn(pythonExecutable, [workerPath], {
      cwd: input.projectRoot,
      env: { ...process.env, OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1', VECLIB_MAXIMUM_THREADS: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const chunks = [];
    let bytes = 0;
    let stopError;
    const stop = (error) => {
      stopError ??= error;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(
      () => stop(workerFailure('研究计算超时，请稍后重试。')),
      input.action === 'preflight' ? 120_000 : 240_000,
    );
    child.stdout.on('data', (chunk) => {
      if (stopError) return;
      bytes += chunk.length;
      if (bytes > reportLimit) {
        stop(workerFailure('研究结果超出服务可读取范围。'));
        return;
      }
      chunks.push(chunk);
    });
    // Worker diagnostics may contain local paths. Drain them without returning them to clients.
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.once('error', () => {
      clearTimeout(timer);
      reject(workerFailure('无法启动研究计算，请检查本地Python与研究模块。'));
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (stopError) {
        reject(stopError);
        return;
      }
      if (code !== 0) {
        reject(workerFailure('研究计算中断，请检查本地日线发布状态后重试。'));
        return;
      }
      try {
        respond(JSON.parse(utf8.decode(Buffer.concat(chunks))));
      } catch {
        reject(workerFailure('研究计算返回了无法读取的结果，请重试。'));
      }
    });
    child.once('spawn', async () => {
      try {
        // Publish the child PID before giving Python a request it can calculate.
        await registerWorker(child.pid);
        if (!stopError) child.stdin.end(JSON.stringify(input));
      } catch {
        stop(workerFailure('无法记录研究计算状态，请检查本地研究目录。'));
      }
    });
  });
}

function validHash(value) {
  return typeof value === 'string' && hashPattern.test(value);
}

function checkPreflight(result) {
  if (!isRecord(result) || !['ready', 'blocked'].includes(result.status) ||
      !isRecord(result.data) || !Array.isArray(result.data.excluded) ||
      !Array.isArray(result.checks) || !Array.isArray(result.limitations) || !Array.isArray(result.repairActions) ||
      (result.status === 'ready' && !validHash(result.data.dataHash))) {
    throw workerFailure('数据预检未返回完整的可复核结果，请重试。');
  }
  return result;
}

function checkReport(result, plan, dataHash) {
  if (!isRecord(result) || result.schema !== 'investor-report.v1') {
    throw workerFailure('研究计算未返回可读取的报告，请重试。');
  }
  if (result.error?.code === 'DATA_HASH_CHANGED' ||
      (validHash(result.data?.dataHash) && result.data.dataHash !== dataHash)) {
    throw dataChanged();
  }
  if (result.status === 'blocked') {
    throw failure(409, 'PREFLIGHT_BLOCKED', '计算时数据资格检查未通过，请重新预检。');
  }
  if (result.status !== 'completed' || !isDeepStrictEqual(result.plan, plan) || result.data?.dataHash !== dataHash ||
      !['reject', 'more_evidence', 'paper_observation'].includes(result.verdict?.code) ||
      !isRecord(result.metrics) || !isRecord(result.validation) ||
      !Array.isArray(result.series) || !Array.isArray(result.trades) || !Array.isArray(result.periods) ||
      !Array.isArray(result.qualityChecks) || !Array.isArray(result.limitations)) {
    throw workerFailure('研究报告与本轮确认的计划不一致，请重新预检。');
  }
  return result;
}

async function directory(path, create) {
  try {
    if (create) {
      try {
        await mkdir(path, { mode: 0o700 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    if (!(await lstat(path)).isDirectory()) throw new Error('not a directory');
    return true;
  } catch (error) {
    if (!create && error.code === 'ENOENT') return false;
    throw failure(500, 'STORAGE_UNAVAILABLE', '无法访问本地研究记录目录，请检查目录权限。');
  }
}

async function readJsonFile(path, byteLimit = reportLimit) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > byteLimit) throw new Error('invalid file');
    return JSON.parse(await file.readFile('utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw failure(500, 'STORAGE_UNAVAILABLE', '无法读取本地研究记录，请检查文件是否完整。');
  } finally {
    await file?.close();
  }
}

async function writeImmutable(path, json) {
  const contents = JSON.stringify(json);
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    if (Buffer.byteLength(contents) > reportLimit) throw new Error('record too large');
    await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
    await link(temporary, path);
  } catch {
    throw failure(500, 'STORAGE_UNAVAILABLE', '无法保存本地研究记录，请检查磁盘可用空间和目录权限。');
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

function busy(action) {
  return action === 'run'
    ? failure(409, 'RUN_IN_PROGRESS', '已有一轮研究正在运行，请等待当前任务结束。')
    : failure(409, 'PREFLIGHT_IN_PROGRESS', '正在检查另一份研究计划的数据，请稍后重试。');
}

function leaseFailure() {
  return failure(500, 'STORAGE_UNAVAILABLE', '无法确认本地研究任务占用状态，请检查研究目录。');
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) throw leaseFailure();
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw leaseFailure();
  }
}

async function leaseStat(path) {
  try {
    const stat = await lstat(path);
    if (!stat.isDirectory()) throw leaseFailure();
    return stat;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw leaseFailure();
  }
}

function sameFile(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino;
}

async function inspectLease(path) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = await leaseStat(path);
    if (!before) return null;
    const owner = await readJsonFile(join(path, 'owner.json'), 1024);
    if (!sameFile(before, await leaseStat(path))) continue;
    if (!isRecord(owner) || typeof owner.jobId !== 'string' || !isJobId.test(owner.jobId) ||
        !['preflight', 'run'].includes(owner.action)) {
      throw leaseFailure();
    }
    let alive = pidAlive(owner.ownerPid);
    if (!alive) {
      // A worker can outlive its service process. Preserve the reservation until it exits.
      for (const action of ['preflight', 'run']) {
        const child = await readJsonFile(join(path, `${action}-worker.json`), 1024);
        if (child) alive = pidAlive(child.pid) || alive;
      }
      if (!sameFile(before, await leaseStat(path))) continue;
    }
    return { ...owner, alive };
  }
  throw leaseFailure();
}

async function reserveLease(research, owner) {
  const active = join(research, '.active');
  const pending = await mkdtemp(join(research, '.starting-'));
  try {
    await writeFile(join(pending, 'owner.json'), JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; attempt < 5; attempt++) {
      const prior = await inspectLease(active);
      if (prior?.alive) throw busy(prior.action);
      if (prior) {
        try {
          // Keep the nonempty destination so another observer of this dead lease
          // cannot move a later owner's directory using the same recovery path.
          await rename(active, join(research, `.interrupted-${prior.jobId}`));
        } catch (error) {
          if (!['ENOENT', 'EEXIST', 'ENOTEMPTY'].includes(error.code)) throw leaseFailure();
        }
        continue;
      }
      try {
        await rename(pending, active);
        return active;
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw leaseFailure();
      }
    }
    throw busy(owner.action);
  } finally {
    await rm(pending, { recursive: true, force: true }).catch(() => {});
  }
}

async function releaseLease(research, active, jobId) {
  const finished = join(research, `.finished-${jobId}`);
  try {
    await rename(active, finished);
    await rm(finished, { recursive: true, force: true });
  } catch {
    throw leaseFailure();
  }
}

function completedJob(accepted, report) {
  return {
    ...accepted, state: 'completed', stage: 'completed', verdict: report.verdict.code,
    dataEnd: report.data.endDate,
  };
}

function jobStatus({ jobId, state, stage, createdAt, error }) {
  return { jobId, state, stage, createdAt, ...(error && { error }) };
}

export function createInvestorResearchService({ projectRoot, pythonExecutable = 'python3', sendJson, runWorker }) {
  const dataRoot = resolve(projectRoot);
  const outputs = join(dataRoot, 'outputs');
  const research = join(outputs, 'investor-research');
  const activePath = join(research, '.active');

  function worker(input, lease) {
    return runWorker ? runWorker(input) : callPython(pythonExecutable, input, (pid) =>
      writeImmutable(join(lease, `${input.action}-worker.json`), { pid }));
  }

  async function researchDirectory(create = false) {
    return await directory(outputs, create) && await directory(research, create);
  }

  async function preflight(plan, lease) {
    return checkPreflight(await worker({ action: 'preflight', projectRoot: dataRoot, plan }, lease));
  }

  function preview(plan) {
    const key = JSON.stringify([dataRoot, plan]);
    if (currentOperation) {
      if (currentOperation.action === 'preflight' && currentOperation.key === key) return currentOperation.result;
      throw busy(currentOperation.action);
    }
    const jobId = randomUUID();
    const operation = { key, action: 'preflight' };
    currentOperation = operation;
    operation.result = (async () => {
      let lease;
      try {
        await researchDirectory(true);
        lease = await reserveLease(research, { ownerPid: process.pid, jobId, action: 'preflight' });
        return await preflight(plan, lease);
      } finally {
        try {
          if (lease) await releaseLease(research, lease, jobId);
        } finally {
          currentOperation = null;
        }
      }
    })();
    return operation.result;
  }

  async function finishJob({ plan, dataHash, ...accepted }, lease) {
    const folder = join(research, accepted.jobId);
    let terminal;
    try {
      const result = await worker({ action: 'run', projectRoot: dataRoot, plan, dataHash }, lease);
      const report = checkReport(result, plan, dataHash);
      await writeImmutable(join(folder, 'report.json'), report);
      terminal = completedJob(accepted, report);
    } catch (error) {
      terminal = {
        ...accepted, state: 'failed', stage: 'failed',
        error: error.status && typeof error.message === 'string' ? error.message : '研究计算失败，请重试。',
      };
    }
    await writeImmutable(join(folder, 'job.json'), terminal);
  }

  async function enqueue(body) {
    const plan = normalizePlan(body.plan);
    if (body.confirmed !== true || typeof body.acceptExclusions !== 'boolean' || !validHash(body.dataHash)) {
      throw invalid('请完成数据预检、确认计划，并明确是否接受排除。');
    }
    if (currentOperation) throw busy(currentOperation.action);
    const jobId = randomUUID();
    currentOperation = { action: 'run' };
    let lease;
    try {
      await researchDirectory(true);
      lease = await reserveLease(research, { ownerPid: process.pid, jobId, action: 'run' });
      const check = await preflight(plan, lease);
      if (validHash(check.data.dataHash) && check.data.dataHash !== body.dataHash) throw dataChanged();
      if (check.status !== 'ready') {
        throw failure(409, 'PREFLIGHT_BLOCKED', '当前数据未通过预检，请按数据检查提示处理。');
      }
      if (check.data.excluded.length && !body.acceptExclusions) {
        throw failure(409, 'EXCLUSIONS_NOT_ACCEPTED', '当前股票池存在排除项，请核对并明确同意后运行。');
      }
      const accepted = {
        jobId, createdAt: new Date().toISOString(), title: plan.title,
        state: 'running', stage: 'running', verdict: null, dataEnd: check.data.endDate ?? null,
        plan, dataHash: body.dataHash,
      };
      const folder = join(research, accepted.jobId);
      await mkdir(folder, { mode: 0o700 });
      await writeImmutable(join(folder, 'accepted.json'), accepted);
      // The accepted record survives the process even if the terminal marker cannot be saved.
      void finishJob(accepted, lease)
        .finally(async () => {
          try {
            await releaseLease(research, lease, jobId);
          } finally {
            currentOperation = null;
          }
        })
        .catch(() => {});
      return jobStatus(accepted);
    } catch (error) {
      try {
        if (lease) await releaseLease(research, lease, jobId);
      } finally {
        currentOperation = null;
      }
      throw error;
    }
  }

  async function readJob(jobId) {
    const folder = join(research, jobId);
    if (!await directory(folder, false)) return null;
    const accepted = await readJsonFile(join(folder, 'accepted.json'));
    if (!accepted) return null;
    const active = await inspectLease(activePath);
    if (active?.jobId === jobId && active.alive) return accepted;
    const finalized = await readJsonFile(join(folder, 'job.json'));
    if (finalized) return finalized;
    if (accepted.jobId === jobId && validHash(accepted.dataHash)) {
      try {
        const plan = normalizePlan(accepted.plan);
        const report = checkReport(await readJsonFile(join(folder, 'report.json')), plan, accepted.dataHash);
        return { ...completedJob(accepted, report), report };
      } catch {
        // An incomplete or unverifiable report must not turn an interrupted job into a completed one.
      }
    }
    return {
      ...accepted, state: 'failed', stage: 'failed', error: '研究任务中断或无法保存，请重新预检后运行。',
    };
  }

  async function listHistory() {
    if (!await researchDirectory()) return { runs: [] };
    const entries = await readdir(research, { withFileTypes: true });
    const ids = entries.filter((entry) => entry.isDirectory() && isJobId.test(entry.name)).map((entry) => entry.name);
    const jobs = [];
    for (const id of ids) {
      const job = await readJob(id);
      if (!job) continue;
      const { jobId, title, createdAt, state, verdict, dataEnd } = job;
      jobs.push({ jobId, title, createdAt, state, verdict, dataEnd });
    }
    jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { runs: jobs.slice(0, 20) };
  }

  async function getJob(jobId) {
    const job = await researchDirectory() ? await readJob(jobId) : null;
    if (!job) throw failure(404, 'RUN_NOT_FOUND', '未找到这轮研究记录。');
    const response = jobStatus(job);
    if (job.state === 'completed') {
      response.report = job.report ?? await readJsonFile(join(research, jobId, 'report.json'));
      if (!response.report) throw failure(500, 'STORAGE_UNAVAILABLE', '研究报告文件缺失。');
    }
    return response;
  }

  return async function handleInvestorResearch(req, res, pathname) {
    if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return false;
    const route = pathname.slice(prefix.length);
    const method = req.method;
    const foundRun = route.match(runRoute);
    try {
      if (method === 'GET' && route === '/schema') {
        sendJson(res, investorResearchSchema);
      } else if (method === 'POST' && route === '/plan') {
        sendJson(res, planIdea(await requestBody(req, ['idea', 'templateId', 'options'])));
      } else if (method === 'POST' && route === '/preflight') {
        const body = await requestBody(req, ['plan']);
        sendJson(res, await preview(normalizePlan(body.plan)));
      } else if (method === 'POST' && route === '/runs') {
        const body = await requestBody(req, ['plan', 'dataHash', 'confirmed', 'acceptExclusions']);
        sendJson(res, await enqueue(body), 202);
      } else if (method === 'GET' && route === '/history') {
        sendJson(res, await listHistory());
      } else if (method === 'GET' && foundRun) {
        const [, jobId, download] = foundRun;
        const job = await getJob(jobId);
        if (download) {
          if (job.state === 'running') throw failure(409, 'RUN_IN_PROGRESS', '请等待研究完成后下载。');
          res.setHeader('Content-Disposition', `attachment; filename="investor-research-${jobId}.json"`);
        }
        sendJson(res, download ? job.report ?? job : job);
      } else {
        const allowed = foundRun || route === '/schema' || route === '/history' ? 'GET'
          : ['/plan', '/preflight', '/runs'].includes(route) ? 'POST' : null;
        if (allowed) {
          res.setHeader('Allow', allowed);
          throw failure(405, 'METHOD_NOT_ALLOWED', '这个研究接口不支持该请求方法。');
        }
        throw failure(404, 'NOT_FOUND', '研究接口不存在。');
      }
    } catch (error) {
      const status = typeof error.status === 'number' ? error.status : 500;
      sendJson(res, {
        error: status === 500 && !error.status ? '研究服务暂时不可用，请重试。' : error.message,
        code: error.status ? error.code : 'INTERNAL_ERROR',
      }, status);
    }
    return true;
  };
}
