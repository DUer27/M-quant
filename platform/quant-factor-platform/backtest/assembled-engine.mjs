import { prepareAssembledConfig, validateAssembledData, assembledRuntimeSpec, publishedAssembledStrategy } from './assembled-data.mjs';
import { createProjectStrategyAdapter } from './adapters/index.mjs';
import { createStrategyDataAccess } from './adapters/data-access.mjs';
import { createCoreMarketProvider } from './core-engine.mjs';
import { coreFeeRules } from './core-data.mjs';
import { accountSteps } from './account-engine.mjs';

export async function runAssembledBacktest(snapshot, input, definition, identity = {}, onProgress = () => {}) {
  const published = publishedAssembledStrategy(definition), prepared = prepareAssembledConfig(input, definition), config = prepared.config;
  const data = validateAssembledData(snapshot, config, definition), spec = assembledRuntimeSpec(definition), snapshotId = identity.snapshotId;
  if (!snapshotId) throw Error('组合回测必须固定历史数据快照ID');
  const dataAccess = createStrategyDataAccess({ market: createCoreMarketProvider(snapshot, snapshotId, definition.id, null, spec) });
  const adapter = createProjectStrategyAdapter(definition.id, { strategyDefinition: published.definition, dataAccess, period: { start: config.period.start, end: config.period.end } });
  adapter.initialize({ dataSnapshotId: snapshotId });
  const strategy = { ...spec, symbols: Object.keys(snapshot.stocks).sort() };
  const runner = accountSteps({ snapshot, data, strategy, portfolio: config.portfolio, rules: coreFeeRules(config),
    config: { start: config.period.start, end: config.period.end, initialCash: config.account.initialCash, statistics: config.statistics, corporateActions: config.corporateActions, signalPositionContext: true }, identity, onProgress, signalMode: 'first_close' });
  let step = runner.next(), callbacks = 0;
  while (!step.done) {
    const context = step.value, day = context.date;
    const result = await adapter.onBar({ asOf: day + 'T18:30:00+08:00', sessionDate: day, sessionClose: day + 'T15:00:00+08:00', nextSessionOpen: context.nextSessionDate + 'T09:30:00+08:00', phase: 'after_close', tradingDayIndex: context.tradingDayIndex, heldCodes: context.heldCodes,
      universe: { ...published.compiled.execution.universe, dataSnapshotId: snapshotId, sessionDate: day, availableAt: day + 'T15:00:00+08:00', codes: data.universes[day].codes } });
    callbacks++;
    step = runner.next(result.status === 'not_due' ? result : { status: result.status, selectedCodes: result.rebalanceSignals.selectedCodes, rankedCandidates: result.rankedCandidates,
      adapter: { strategyId: result.strategyId, adapterVersion: result.adapterVersion, configHash: result.configHash, factorVersion: result.factorVersion, asOf: result.asOf, executionNotBefore: result.executionNotBefore, exitCodes: result.rebalanceSignals.exitCodes } });
  }
  if (Object.values(step.value.checks).some(value => value === false)) throw Error('组合策略账户检查未通过，拒绝发布结果');
  return { ...step.value, config, configHash: prepared.configHash, adapterCallbacks: callbacks,
    strategyProduct: published.definition,
    provenance: { ...step.value.provenance, variant: spec.variant, formulaSha256: data.audit.formula.formulaSha256, sourceScriptSha256: data.audit.formula.sourceScriptSha256,
      availabilityModel: snapshot.availabilityModel, universe: 'historical_' + config.universe.id, strategyAdapter: adapter.describe(), executionConfigHash: prepared.executionConfigHash,
      publishedDefinitionSha256: published.definitionSha256, sourceProductId: definition.source.productId } };
}
