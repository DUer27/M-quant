import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createQuantEngineerDb } from '../quant-engineer-db.mjs';
import { createCoreBacktestService } from '../backtest/core-service.mjs';
import { createStrategyBacktestService } from '../backtest/service.mjs';
import { createResultsDatabase } from '../backtest/results-database.mjs';
import { readCoreSnapshot } from '../backtest/core-data.mjs';
import { assembledDefaultConfig, prepareAssembledConfig, validateAssembledData, publishedAssembledStrategy } from '../backtest/assembled-data.mjs';
import { runAssembledBacktest } from '../backtest/assembled-engine.mjs';
import { auditAssembledReport } from '../backtest/assembled-audit.mjs';
import { makeAssembledResult } from './fixtures/assembled-strategy-fixture.mjs';

const project = resolve(import.meta.dirname, '../../..'), original = readCoreSnapshot(project), identity = { runId: 'assembled-unit', snapshotId: original.manifest.snapshotId };
function fixture(t, result = makeAssembledResult()) {
  const root = mkdtempSync(join(tmpdir(), 'mquant-assembled-backtest-')), database = createQuantEngineerDb({ platformRoot: root });
  const product = database.saveAnalysis({ result }).strategyProducts[0], strategy = database.publishStrategyProduct(product.id).strategy;
  t.after(() => { database.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, database, strategy };
}
function snapshotFixture(root, snapshot = original.snapshot) {
  const payload = JSON.stringify(snapshot), snapshotId = createHash('sha256').update(payload).digest('hex'), folder = join(root, 'outputs/core-backtest/snapshots', snapshotId);
  mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, 'data.json'), payload);
  writeFileSync(join(root, 'outputs/core-backtest/latest-snapshot.json'), JSON.stringify({ ...original.manifest, snapshotId, sha256: snapshotId }));
  return { folder, snapshotId };
}
async function completed(service, runId) {
  const until = Date.now() + 15000; let job;
  do { await new Promise(resolveWait => setTimeout(resolveWait, 25)); job = service.get(runId); } while (['queued', 'running'].includes(job.status) && Date.now() < until);
  assert.equal(job.status, 'succeeded', job.error); return job;
}

test('组合配置保留发布身份、冻结参数和完整运行哈希；只允许调整运行设置', t => {
  const { strategy } = fixture(t), config = assembledDefaultConfig(strategy), prepared = prepareAssembledConfig(config, strategy);
  assert.equal(prepared.config.strategy.id, strategy.id); assert.equal(prepared.config.portfolio.selectionCount, 2); assert.equal(prepared.config.portfolio.targetExposure, .8);
  const other = prepareAssembledConfig({ account: { initialCash: 234567 }, costs: { commissionRate: .001 } }, strategy);
  assert.equal(other.config.account.initialCash, 234567); assert.notEqual(other.configHash, prepared.configHash); assert.equal(other.executionConfigHash, prepared.executionConfigHash);
  for (const input of [{ portfolio: { selectionCount: 30 } }, { strategy: { id: 'core_volume_price_trend_v1' } }, { universe: { id: 'all_a' } }, { execution: { fillTime: 'same_close' } }, { period: { start: '2026-11-01', end: '2026-12-01', endPolicy: 'explicit' } }, { extra: true }]) assert.throws(() => prepareAssembledConfig(input, strategy));
  const changed = structuredClone(strategy); changed.strategyDefinition.execution.portfolio.selectionCount = 1;
  assert.throws(() => publishedAssembledStrategy(changed), /SHA-256/);
  assert.throws(() => publishedAssembledStrategy(strategy.strategyDefinition), /已确认入池/);
});

test('真实冻结数据通过逐日成分、原公式和126条预热检查，预检本身不产生绩效', t => {
  const { strategy } = fixture(t), config = prepareAssembledConfig({}, strategy).config, data = validateAssembledData(original.snapshot, config, strategy);
  assert.equal(data.dates.length, 20); assert.deepEqual(data.audit.factorNames, ['trend_alignment', 'volume_price_confirmation', 'crowding_risk']); assert.equal(data.audit.warmup.observations, 126);
  assert.equal(data.audit.strategyId, strategy.id); assert.equal(data.audit.publishedDefinitionSha256, strategy.poolEntry.definitionSha256);
});

test('缺少预热、历史成分、因子、状态或公式版本时阻断组合回测', t => {
  const { strategy } = fixture(t), config = prepareAssembledConfig({}, strategy).config;
  const mutations = [
    snapshot => { snapshot.stocks['600000'].bars = snapshot.stocks['600000'].bars.filter(row => row.date !== snapshot.calendar[snapshot.calendar.indexOf(config.period.start) - 10]); },
    snapshot => { snapshot.memberships[config.period.start].members.pop(); },
    snapshot => { snapshot.factors[config.period.start].rows.pop(); },
    snapshot => { delete snapshot.stocks['600000'].bars.find(row => row.date === config.period.start).tradestatus; },
    snapshot => { snapshot.formula.formulaSha256 = 'a'.repeat(64); },
    snapshot => { snapshot.memberships[config.period.start].versionDates = ['2026-11-09']; },
  ];
  for (const mutate of mutations) { const snapshot = structuredClone(original.snapshot); mutate(snapshot); assert.throws(() => validateAssembledData(snapshot, config, strategy)); }
});

test('组合策略进入共用账户真实产生成交、费用、净值及公司行动账本，复跑一致', async t => {
  const { strategy } = fixture(t), report = await runAssembledBacktest(original.snapshot, {}, strategy, identity), repeated = await runAssembledBacktest(original.snapshot, {}, strategy, identity);
  assert.equal(report.strategy.id, strategy.id); assert.equal(report.observations, 20); assert.equal(report.signals.length, 4); assert.ok(report.fills.length > 0); assert.ok(report.fees.accountingFees > 0);
  assert.equal(report.fills[0].date, '2026-11-03'); assert.ok(report.fills.every(fill => fill.date > fill.signalDate)); assert.ok(report.daily.every(row => row.holdings.length <= 2));
  for (const key of ['cashLedger', 'portfolioValuation', 'realizedAndOpenPnl', 'nonnegativeCash', 'allSignalsBeforeFills', 'maxHoldings']) assert.equal(report.checks[key], true);
  assert.deepEqual(report.signals, repeated.signals); assert.deepEqual(report.fills, repeated.fills); assert.deepEqual(report.daily, repeated.daily); assert.deepEqual(report.metrics, repeated.metrics);
  assert.equal(auditAssembledReport(report, original.snapshot).passed, true);
  for(const mutate of [r=>{r.fills[0].commission+=1;},r=>{r.daily[0].nav+=.01;},r=>{r.signals[0].selectedCodes.reverse();}]){const changed=structuredClone(report);mutate(changed);assert.throws(()=>auditAssembledReport(changed,original.snapshot),/独立回测核对失败/);}
  assert.equal(report.configHash, prepareAssembledConfig({}, strategy).configHash); assert.equal(report.provenance.publishedDefinitionSha256, strategy.poolEntry.definitionSha256);
});

test('后续日期因子变动不影响早期信号和成交；资金费用独立生效', async t => {
  const { strategy } = fixture(t), first = await runAssembledBacktest(original.snapshot, {}, strategy, identity), snapshot = structuredClone(original.snapshot);
  for (const row of snapshot.factors['2026-11-09'].rows) row.values.trend_alignment = 1 - row.values.trend_alignment;
  const later = await runAssembledBacktest(snapshot, {}, strategy, identity), changedCosts = await runAssembledBacktest(original.snapshot, { account: { initialCash: 234567 }, costs: { commissionRate: .001 } }, strategy, identity);
  assert.deepEqual(first.signals.filter(row => row.date < '2026-11-09'), later.signals.filter(row => row.date < '2026-11-09'));
  assert.deepEqual(first.fills.filter(row => row.date < '2026-11-09'), later.fills.filter(row => row.date < '2026-11-09'));
  assert.deepEqual(first.signals.map(row => row.selectedCodes), changedCosts.signals.map(row => row.selectedCodes)); assert.notEqual(first.finalAccount.equity, changedCosts.finalAccount.equity);
});

test('真实worker冻结策略及数据SHA，成功自动归档并在重建服务后可查询', async t => {
  const { root, database, strategy } = fixture(t); snapshotFixture(root);
  const results = createResultsDatabase({ projectRoot: root }); t.after(() => results.close());
  const options = { projectRoot: root, getDefinitions: () => database.listPoolStrategies(), onCompleted: (job, report) => results.archive('core', job, report) };
  const service = createCoreBacktestService(options), preflight = service.preflight({ strategyId: strategy.id, start: '2026-11-02', end: '2026-11-27' });
  assert.equal(preflight.canRunBacktest, true); assert.equal(preflight.archive.currentFileHashesVerified, true); assert.equal(preflight.metrics, null);
  const spec = service.spec().strategies.find(row => row.id === strategy.id); assert.equal(spec.canRunBacktest, true); assert.equal(spec.lockedStrategyRules, true);
  const job = service.create({ ...spec.defaultConfig, account: { initialCash: 234567 } }); await completed(service, job.runId);
  const report = service.result(job.runId), savedJob = service.get(job.runId);
  assert.equal(report.config.account.initialCash, 234567); assert.equal(report.provenance.strategySnapshotSha256, savedJob.strategySnapshotSha256); assert.ok(report.provenance.codeHashes['assembled-engine.mjs']);
  assert.equal(results.overview().runs, 1); assert.equal(results.report('core:' + job.runId).strategy.id, strategy.id);
  assert.ok(readFileSync(join(root, 'outputs/core-backtest/runs', job.runId, 'strategy-snapshot.json'), 'utf8').includes(strategy.id));
  const restored = createCoreBacktestService(options); assert.deepEqual(restored.result(job.runId), report);
  const tampered = structuredClone(report); tampered.provenance.executionConfigHash = 'bad';
  assert.throws(() => results.archive('core', savedJob, tampered), /来源指纹/);
});

test('取消、并发及快照篡改不发布组合策略收益', async t => {
  const { root, database, strategy } = fixture(t), snapshot = snapshotFixture(root), worker = new EventEmitter(); worker.terminate = async () => 0;
  const service = createCoreBacktestService({ projectRoot: root, getDefinitions: () => database.listPoolStrategies(), workerFactory: () => worker });
  const job = service.create(assembledDefaultConfig(strategy)); assert.throws(() => service.create(assembledDefaultConfig(strategy)), /正在运行/);
  await service.cancel(job.runId); assert.equal(service.get(job.runId).status, 'cancelled'); assert.throws(() => service.result(job.runId));
  writeFileSync(join(snapshot.folder, 'data.json'), '{}'); assert.throws(() => service.create(assembledDefaultConfig(strategy)), /SHA-256/);
});

test('统一服务开放组合策略预检、配置和运行接口，拒绝跨站提交', async t => {
  const { root, database, strategy } = fixture(t); snapshotFixture(root); let body, sent;
  const service = createStrategyBacktestService({ projectRoot: root, getDefinitions: () => database.listPoolStrategies(), sendJson: (_res, data, status = 200) => { sent = { data, status }; }, readJsonBody: async () => body });
  const req = { method: 'GET', headers: {} };
  await service(req, {}, '/strategy-backtest-api/strategies'); assert.equal(sent.data.strategies.find(row => row.id === strategy.id).canRunBacktest, true);
  body = { strategyId: strategy.id, start: '2026-11-02', end: '2026-11-27' }; await service({ method: 'POST', headers: {} }, {}, '/strategy-backtest-api/preflight'); assert.equal(sent.data.decision, 'ready');
  body = assembledDefaultConfig(strategy); await service({ method: 'POST', headers: {} }, {}, '/strategy-backtest-api/validate-config'); assert.equal(sent.data.valid, true);
  await service({ method: 'POST', headers: { origin: 'https://untrusted.invalid', host: 'localhost' } }, {}, '/strategy-backtest-api/runs'); assert.equal(sent.status, 403);
});
