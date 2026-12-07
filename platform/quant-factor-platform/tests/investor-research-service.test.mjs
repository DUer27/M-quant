import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { createInvestorResearchService } from '../investor-research-service.mjs';

const hash = 'b'.repeat(64);
const changedHash = 'c'.repeat(64);
const data = {
  startDate: '2024-01-02', endDate: '2026-12-04', expectedDate: '2026-12-04',
  ageTradingDays: 0, sourceLabel: '测试发布数据', adjustment: 'qfq', poolName: '测试股票池',
  requestedAssets: 5, eligibleAssets: 5, excluded: [], dataHash: hash,
};
const preflight = { status: 'ready', data, checks: [], limitations: [], repairActions: [] };

function report(plan, dataOverride = data) {
  return {
    schema: 'investor-report.v1', status: 'completed', plan, data: dataOverride,
    verdict: {
      code: 'more_evidence', title: '补证据', summary: '样本尚少',
      reasons: ['仅有一个验证批次'], nextSteps: ['扩充样本'],
    },
    metrics: {
      totalReturn: 0.01, benchmarkReturn: 0.005, excessReturn: 0.005, maxDrawdown: 0.002,
      winRate: 1, independentPeriods: 1, signalTrades: 1, fees: 0.001,
      excessMean: 0.005, excessCI: [null, null],
    },
    validation: {
      trainStart: '2024-01-02', trainEnd: '2026-10-01', testStart: '2026-11-21',
      testEnd: '2026-12-04', holdDays: plan.holdDays, embargoDays: plan.holdDays,
      independentPeriods: 1, baseline: '同池等权', method: '不重叠批次',
    },
    series: [], trades: [], periods: [], qualityChecks: [], limitations: [],
  };
}

function requestAt(port) {
  const origin = `http://127.0.0.1:${port}`;
  const request = async (path, body, headers) => {
    const response = await fetch(`${origin}/investor-research-api${path}`, {
      signal: AbortSignal.timeout(3000),
      ...(body === undefined ? {} : {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    });
    const json = await response.json();
    return { status: response.status, headers: response.headers, json };
  };
  return Object.assign(request, { origin });
}

async function startServer(t, projectRoot, runWorker) {
  const sendJson = (res, body, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };
  const handler = createInvestorResearchService({ projectRoot, sendJson, runWorker });
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (!await handler(req, res, pathname)) {
      sendJson(res, { error: 'missing' }, 404);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return requestAt(server.address().port);
}

async function startPeerProcess(t, projectRoot) {
  const serviceUrl = new URL('../investor-research-service.mjs', import.meta.url);
  const script = `
    import { createServer } from 'node:http';
    import { createInvestorResearchService } from ${JSON.stringify(serviceUrl.href)};
    const handler = createInvestorResearchService({
      projectRoot: process.argv[1],
      sendJson(res, body, status = 200) {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      },
      runWorker() { throw new Error('a second worker started'); },
    });
    const server = createServer((req, res) => handler(req, res, req.url));
    server.listen(0, '127.0.0.1', () => process.send(server.address().port));
  `;
  const peer = spawn(process.execPath, ['--input-type=module', '-e', script, projectRoot],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(peer, 'exit');
  t.after(async () => {
    peer.kill();
    await exited;
  });
  const port = await Promise.race([
    once(peer, 'message').then(([port]) => port),
    exited.then(() => assert.fail('peer process exited before starting')),
  ]);
  return requestAt(port);
}

async function fixture(t, worker) {
  const projectRoot = await mkdtemp(join(tmpdir(), 'investor-research-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const request = await startServer(t, projectRoot, worker);
  const planned = await request('/plan', { idea: '放量突破' });
  assert.equal(planned.status, 200);
  const plan = planned.json.plan;
  const run = (overrides) => request('/runs', {
    plan, dataHash: hash, confirmed: true, acceptExclusions: false, ...overrides,
  });
  return { request, run, plan, projectRoot };
}

async function settled(request, jobId) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const { json } = await request(`/runs/${jobId}`);
    if (json.state !== 'running') return json;
    await pause(10);
  }
  assert.fail('research job did not finish');
}

test('serves the schema and plan without touching data, validates requests before Python', async (t) => {
  const { request, run, plan } = await fixture(t, () => assert.fail('worker called with invalid payload'));
  assert.equal((await request('/schema')).json.templates.length, 4);
  assert.equal((await request('/plan', { idea: '关注公司新闻' })).json.status, 'needs_clarification');
  assert.equal((await request('/plan', { idea: '放量突破', path: '/tmp/file' })).status, 400);
  assert.equal((await request('/plan', '{')).status, 400);
  assert.equal((await request('/plan', ' '.repeat(70000))).status, 413);
  assert.equal((await request('/preflight', { plan: { ...plan, holdDays: 99 } })).status, 400);
  assert.equal((await request('/preflight', { plan, extra: true })).status, 400);
  assert.equal((await run({ confirmed: 'true' })).status, 400);
  assert.equal((await run({ acceptExclusions: undefined })).status, 400);
  assert.equal((await run({ dataHash: '../other.json' })).status, 400);
  assert.equal((await request('/runs/other.json')).status, 404);
});

test('rejects a supplied cross-origin header before planning, starting a worker, or writing a run', async (t) => {
  const { request, plan, projectRoot } = await fixture(t, () => assert.fail('cross-origin request reached worker'));
  const otherPort = new URL(request.origin);
  otherPort.port = otherPort.port === '1' ? '2' : '1';
  const runBody = { plan, dataHash: hash, confirmed: true, acceptExclusions: false };
  for (const [path, body] of [['/plan', { idea: '放量突破' }], ['/preflight', { plan }], ['/runs', runBody]]) {
    const response = await request(path, body, { Origin: otherPort.origin });
    assert.equal(response.status, 403, path);
    assert.equal(response.json.code, 'ORIGIN_NOT_ALLOWED');
  }
  for (const Origin of ['null', request.origin.replace('http:', 'https:')]) {
    assert.equal((await request('/runs', runBody, { Origin })).status, 403);
  }
  assert.deepEqual(await readdir(projectRoot), []);
});

test('public research POSTs require JSON and permit both matching Origin and originless JSON', async (t) => {
  const { request, plan, projectRoot } = await fixture(t, () => preflight);
  const plain = await request('/preflight', { plan }, { 'Content-Type': 'text/plain' });
  assert.equal(plain.status, 415);
  assert.equal(plain.json.code, 'UNSUPPORTED_MEDIA_TYPE');
  assert.deepEqual(await readdir(projectRoot), []);
  const browser = await request('/preflight', { plan }, {
    'Content-Type': 'application/json; charset=utf-8', Origin: request.origin,
  });
  assert.equal(browser.status, 200);
  assert.equal(browser.json.status, 'ready');
  assert.equal((await request('/preflight', { plan })).status, 200);
});

test('rechecks source fingerprints before accepting a job', async (t) => {
  const { request, run, plan } = await fixture(t, ({ action }) => {
    assert.equal(action, 'preflight');
    return { ...preflight, data: { ...data, dataHash: changedHash } };
  });
  assert.equal((await request('/preflight', { plan })).json.data.dataHash, changedHash);
  const response = await run();
  assert.equal(response.status, 409);
  assert.equal(response.json.code, 'DATA_CHANGED');
  assert.deepEqual((await request('/history')).json.runs, []);
});

test('requires explicit acceptance of excluded stocks and refuses a blocked preflight', async (t) => {
  let check = {
    ...preflight, data: { ...data, requestedAssets: 6, excluded: [{ code: '000001', name: '甲', reason: '历史不足' }] },
  };
  const { run } = await fixture(t, ({ action, plan, dataHash }) => {
    if (action === 'preflight') return check;
    assert.equal(dataHash, hash);
    return report(plan, check.data);
  });
  const exclusions = await run();
  assert.equal(exclusions.status, 409);
  assert.equal(exclusions.json.code, 'EXCLUSIONS_NOT_ACCEPTED');
  check = { ...check, status: 'blocked' };
  const blocked = await run({ acceptExclusions: true });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.code, 'PREFLIGHT_BLOCKED');
});

test('one submission reserves the worker even while checking data', async (t) => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  let entered;
  const checking = new Promise((resolve) => { entered = resolve; });
  const { request, run } = await fixture(t, async ({ action, plan }) => {
    if (action === 'preflight') {
      entered();
      await pending;
      return preflight;
    }
    return report(plan);
  });

  const first = run();
  try {
    await checking;
    const conflict = await run();
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.code, 'RUN_IN_PROGRESS');
  } finally {
    release();
  }
  const accepted = await first;
  assert.equal(accepted.status, 202);
  assert.equal(accepted.json.state, 'running');
  assert.equal((await settled(request, accepted.json.jobId)).state, 'completed');
});

test('shares an identical in-flight preflight and denies unrelated calculations while busy', async (t) => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  let entered;
  const checking = new Promise((resolve) => { entered = resolve; });
  let preflightCalls = 0;
  const { request, run, plan } = await fixture(t, async () => {
    preflightCalls++;
    entered();
    await pending;
    return preflight;
  });
  const changed = await request('/plan', { idea: '放量突破', options: { holdDays: 12 } });
  const first = request('/preflight', { plan });
  await checking;
  const duplicate = request('/preflight', { plan });
  try {
    const surplus = await request('/preflight', { plan: changed.json.plan });
    assert.equal(surplus.status, 409);
    assert.equal(surplus.json.code, 'PREFLIGHT_IN_PROGRESS');
    assert.equal((await run()).status, 409);
  } finally {
    release();
  }
  assert.deepEqual((await first).json, preflight);
  assert.deepEqual((await duplicate).json, preflight);
  assert.equal(preflightCalls, 1);
});

test('another server process sees the active job and declines competing runs or previews', async (t) => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const { request, run, plan, projectRoot } = await fixture(t, async ({ action, plan }) => {
    if (action === 'preflight') return preflight;
    await pending;
    return report(plan);
  });
  const peer = await startPeerProcess(t, projectRoot);
  const accepted = await run();
  const jobId = accepted.json.jobId;
  try {
    const current = await peer(`/runs/${jobId}`);
    assert.equal(current.json.state, 'running');
    assert.equal((await peer('/history')).json.runs[0].state, 'running');
    const runBody = { plan, dataHash: hash, confirmed: true, acceptExclusions: false };
    const duplicate = await peer('/runs', runBody);
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.json.code, 'RUN_IN_PROGRESS');
    for (const endpoint of [request, peer]) {
      const preview = await endpoint('/preflight', { plan });
      assert.equal(preview.status, 409);
      assert.equal(preview.json.code, 'RUN_IN_PROGRESS');
    }
  } finally {
    release();
  }
  assert.equal((await settled(peer, jobId)).state, 'completed');
});

test('recovers an interrupted job only after both its owner and worker have exited', async (t) => {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
  await once(child, 'exit');
  const jobId = randomUUID();
  const { run, request, projectRoot } = await fixture(t, ({ action, plan }) =>
    action === 'preflight' ? preflight : report(plan),
  );
  const research = join(projectRoot, 'outputs', 'investor-research');
  const job = join(research, jobId);
  const lock = join(research, '.active');
  await mkdir(job, { recursive: true });
  await mkdir(lock);
  const accepted = { jobId, title: '放量突破', createdAt: '2026-12-06T01:00:00.000Z',
    state: 'running', stage: 'running', verdict: null, dataEnd: data.endDate };
  await writeFile(join(job, 'accepted.json'), JSON.stringify(accepted));
  await writeFile(join(lock, 'owner.json'), JSON.stringify({ ownerPid: child.pid, jobId, action: 'run' }));
  const childRecord = join(lock, 'run-worker.json');
  await writeFile(childRecord, JSON.stringify({ pid: process.pid }));
  assert.equal((await request(`/runs/${jobId}`)).json.state, 'running');
  assert.equal((await run()).json.code, 'RUN_IN_PROGRESS');
  await rm(childRecord);
  assert.equal((await request(`/runs/${jobId}`)).json.state, 'failed');
  const retry = await run();
  assert.equal(retry.status, 202);
  assert.equal((await settled(request, retry.json.jobId)).state, 'completed');
  assert.deepEqual(JSON.parse(await readFile(join(job, 'accepted.json'), 'utf8')), accepted);
});

test('rejects symlink and malformed active leases without touching their targets', async (t) => {
  const { run, projectRoot } = await fixture(t, () => assert.fail('invalid lease reached the worker'));
  const research = join(projectRoot, 'outputs', 'investor-research');
  const lock = join(research, '.active');
  const sentinel = join(projectRoot, 'untouched');
  await mkdir(research, { recursive: true });
  await writeFile(sentinel, 'original');
  await symlink(sentinel, lock);
  assert.equal((await run()).json.code, 'STORAGE_UNAVAILABLE');
  assert.equal(await readFile(sentinel, 'utf8'), 'original');
  await rm(lock);
  await mkdir(lock);
  await writeFile(join(lock, 'owner.json'), JSON.stringify({ ownerPid: -1, jobId: randomUUID(), action: 'run' }));
  assert.equal((await run()).json.code, 'STORAGE_UNAVAILABLE');
});

test('completed reports remain downloadable and unchanged after newer runs and service restart', async (t) => {
  const { request, run, projectRoot, plan } = await fixture(t, ({ action, plan }) => (
    action === 'preflight' ? preflight : report(plan)
  ));
  const first = await run();
  assert.equal(first.status, 202);
  const jobId = first.json.jobId;
  const job = await settled(request, jobId);
  assert.equal(job.state, 'completed');
  assert.deepEqual(job.report, report(plan));

  const changed = await request('/plan', { idea: '放量突破', options: { holdDays: 12 } });
  const second = await run({ plan: changed.json.plan });
  assert.equal(second.status, 202);
  assert.notEqual(second.json.jobId, jobId);
  await settled(request, second.json.jobId);

  const restarted = await startServer(t, projectRoot, () => assert.fail('history unexpectedly called Python'));
  const history = (await restarted('/history')).json.runs;
  assert.deepEqual(history.map((entry) => entry.jobId), [second.json.jobId, jobId]);
  assert.deepEqual(history[1], {
    jobId, title: plan.title, createdAt: first.json.createdAt, state: 'completed',
    verdict: 'more_evidence', dataEnd: '2026-12-04',
  });
  const download = await restarted(`/runs/${jobId}/download`);
  assert.equal(download.status, 200);
  assert.match(download.headers.get('Content-Disposition'), /attachment; filename="investor-research-/);
  assert.deepEqual(download.json, job.report);
});

test('recovers a published report when the process stopped before writing terminal status', async (t) => {
  const { request, run, projectRoot, plan } = await fixture(t, ({ action, plan }) =>
    action === 'preflight' ? preflight : report(plan),
  );
  const { json: accepted } = await run();
  const jobId = accepted.jobId;
  const endpoint = `/runs/${jobId}`;
  const original = await settled(request, jobId);
  const storage = join(projectRoot, 'outputs', 'investor-research', jobId);
  const published = join(storage, 'report.json');
  const originalBytes = await readFile(published);
  await rm(join(storage, 'job.json'));

  const restarted = await startServer(t, projectRoot, () => assert.fail('recovery started Python'));
  const { json: recovered } = await restarted(endpoint);
  assert.equal(recovered.state, 'completed');
  assert.deepEqual(recovered, original);
  assert.deepEqual((await restarted('/history')).json.runs, [{
    jobId, title: plan.title, createdAt: accepted.createdAt, state: 'completed',
    verdict: 'more_evidence', dataEnd: '2026-12-04',
  }]);
  const downloaded = await restarted(`${endpoint}/download`);
  assert.equal(downloaded.status, 200);
  assert.deepEqual(downloaded.json, original.report);
  assert.deepEqual(await readFile(published), originalBytes);
});

test('recovery refuses published reports for a different plan or data fingerprint', async (t) => {
  const { request, run, projectRoot, plan } = await fixture(t, ({ action, plan }) =>
    action === 'preflight' ? preflight : report(plan),
  );
  const { json: changed } = await request('/plan', { idea: '放量突破', options: { holdDays: 12 } });
  for (const wrongReport of [report(changed.plan), report(plan, { ...data, dataHash: changedHash })]) {
    const { json: accepted } = await run();
    const jobId = accepted.jobId;
    const endpoint = `/runs/${jobId}`;
    await settled(request, jobId);
    const storage = join(projectRoot, 'outputs', 'investor-research', jobId);
    const savedAcceptance = JSON.parse(await readFile(join(storage, 'accepted.json'), 'utf8'));
    await rm(join(storage, 'job.json'));
    await writeFile(join(storage, 'report.json'), JSON.stringify(wrongReport));
    const { json: rejected } = await request(endpoint);
    assert.equal(rejected.state, 'failed');
    assert.equal(rejected.report, undefined);
    assert.equal((await request(`${endpoint}/download`)).json.schema, undefined);
    assert.deepEqual(savedAcceptance.plan, plan);
    assert.equal(savedAcceptance.dataHash, hash);
  }
});

test('a stale fingerprint detected inside the calculation becomes a failed job', async (t) => {
  const { request, run } = await fixture(t, ({ action, plan }) => action === 'preflight' ? preflight : {
    ...report(plan, { ...data, dataHash: changedHash }), status: 'blocked',
    error: { code: 'DATA_HASH_CHANGED', message: '数据已变化' },
  });
  const accepted = await run();
  assert.equal(accepted.status, 202);
  const job = await settled(request, accepted.json.jobId);
  assert.equal(job.state, 'failed');
  assert.match(job.error, /变化/);
  assert.equal(job.report, undefined);
});

test('a worker failure releases the run slot and leaves a failed history record', async (t) => {
  let fail = true;
  const { request, run } = await fixture(t, ({ action, plan }) => {
    if (action === 'preflight') return preflight;
    if (fail) throw new Error('internal worker error');
    return report(plan);
  });
  const accepted = await run();
  const job = await settled(request, accepted.json.jobId);
  assert.equal(job.state, 'failed');
  assert.match(job.error, /研究/);
  assert.equal((await request('/history')).json.runs[0].state, 'failed');
  fail = false;
  const retry = await run();
  assert.equal(retry.status, 202);
  assert.equal((await settled(request, retry.json.jobId)).state, 'completed');
});
