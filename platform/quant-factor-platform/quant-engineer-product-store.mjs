import { createHash, randomUUID } from 'node:crypto';
import { buildCompletedStrategyProducts } from './quant-engineer-product.mjs';

export function createStrategyProductStore({ db, getAnalysis, getStrategy }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS strategy_products (
      id TEXT PRIMARY KEY, analysis_id TEXT NOT NULL REFERENCES analyses(id),
      product_key TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'completed', definition_json TEXT NOT NULL,
      created_at TEXT NOT NULL, UNIQUE (analysis_id, product_key)
    );
    CREATE TABLE IF NOT EXISTS strategy_pool_entries (
      pool_id TEXT PRIMARY KEY,
      source_product_id TEXT NOT NULL UNIQUE REFERENCES strategy_products(id),
      analysis_id TEXT NOT NULL REFERENCES analyses(id),
      definition_json TEXT NOT NULL, definition_sha256 TEXT NOT NULL, published_at TEXT NOT NULL
    );
  `);
  if (!db.prepare('PRAGMA table_info(analyses)').all().some(column => column.name === 'product_validation_json')) db.exec("ALTER TABLE analyses ADD COLUMN product_validation_json TEXT NOT NULL DEFAULT '[]'");
  const poolEntry = row => row ? { id: row.pool_id, sourceProductId: row.source_product_id, analysisId: row.analysis_id, definitionSha256: row.definition_sha256, publishedAt: row.published_at, status: 'pending_backtest' } : null;
  const rowToProduct = row => ({ id: row.id, analysisId: row.analysis_id, productKey: row.product_key, name: row.name, version: row.version, status: row.status, definition: JSON.parse(row.definition_json), poolEntry: poolEntry(db.prepare('SELECT * FROM strategy_pool_entries WHERE source_product_id = ?').get(row.id)), createdAt: row.created_at });
  const getStrategyProduct = productId => { const row = db.prepare('SELECT * FROM strategy_products WHERE id = ?').get(productId); return row ? rowToProduct(row) : null; };
  const listStrategyProducts = () => db.prepare('SELECT * FROM strategy_products ORDER BY created_at DESC, id LIMIT 200').all().map(rowToProduct);
  const listPoolStrategies = () => db.prepare('SELECT * FROM strategy_pool_entries ORDER BY published_at, pool_id').all().map(row => ({ ...JSON.parse(row.definition_json), poolEntry: poolEntry(row) }));

  function prepare(result) {
    return buildCompletedStrategyProducts(result, result.strategy_products?.length ? {
      factors: db.prepare('SELECT id, definition_json FROM factors').all().map(row => ({ id: row.id, definition: JSON.parse(row.definition_json) })),
      skeletons: db.prepare('SELECT id, definition_json FROM strategies').all().map(row => ({ id: row.id, definition: JSON.parse(row.definition_json) })),
    } : {});
  }

  function saveAnalysisProducts(analysisId, prepared, timestamp) {
    const insert = db.prepare('INSERT INTO strategy_products (id, analysis_id, product_key, name, version, definition_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const product of prepared.accepted) insert.run(`product_${randomUUID()}`, analysisId, product.productKey, product.name, product.version, JSON.stringify(product.definition), timestamp);
    db.prepare('UPDATE analyses SET product_validation_json = ? WHERE id = ?').run(JSON.stringify(prepared.issues), analysisId);
  }

  function forAnalysis(analysisId) {
    return {
      strategyProducts: db.prepare('SELECT * FROM strategy_products WHERE analysis_id = ? ORDER BY created_at, id').all(analysisId).map(rowToProduct),
      productIssues: JSON.parse(db.prepare('SELECT product_validation_json FROM analyses WHERE id = ?').get(analysisId)?.product_validation_json || '[]'),
    };
  }

  function publishStrategyDraft(strategyId) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const strategy = getStrategy?.(strategyId);
      if (!strategy) throw Object.assign(Error('策略草案不存在'), { status: 404 });
      const productKey = `direct:${strategy.id}`;
      let product = db.prepare('SELECT * FROM strategy_products WHERE analysis_id = ? AND product_key = ?').get(strategy.analysis_id, productKey);
      const analysis = getAnalysis(strategy.analysis_id);
      const timestamp = new Date().toISOString();
      const definition = strategy.definition || {
        id: strategy.strategy_key || strategy.id,
        name: strategy.name,
        universe: strategy.universe,
        ranking: strategy.ranking,
        rebalance: strategy.rebalance,
        risk: strategy.risk_constraints,
      };
      if (!product) {
        const productId = `product_direct_${randomUUID()}`;
        db.prepare('INSERT INTO strategy_products (id, analysis_id, product_key, name, version, definition_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          productId, strategy.analysis_id, productKey, strategy.name, String(definition.version || definition.contract_version || 'draft'), JSON.stringify(definition), timestamp,
        );
        product = db.prepare('SELECT * FROM strategy_products WHERE id = ?').get(productId);
      }
      const existing = db.prepare('SELECT * FROM strategy_pool_entries WHERE source_product_id = ?').get(product.id);
      if (existing) {
        db.exec('COMMIT');
        return { created: false, strategy: { ...JSON.parse(existing.definition_json), poolEntry: poolEntry(existing) }, poolEntry: poolEntry(existing) };
      }
      const published = {
        id: `qe_${product.id}`,
        kind: 'engineer_strategy',
        name: strategy.name,
        version: String(definition.version || definition.contract_version || 'draft'),
        status: 'engineer_pending_backtest',
        dataPolicy: '工程师生成策略已确认进入回测策略池；确认入池不代表完成交易回测。',
        source: { module: 'quant-engineer', productId: product.id, strategyId: strategy.id, analysisId: strategy.analysis_id, publishedAt: timestamp },
        universe: definition.universe || strategy.universe,
        portfolioRules: { ranking: definition.ranking || strategy.ranking, rebalance: definition.rebalance || strategy.rebalance, entry: definition.entry_rule, exit: definition.exit_rule, risk: definition.risk || strategy.risk_constraints },
        strategyDefinition: definition,
        factors: analysis?.factors || [],
        documentIds: (analysis?.documents || []).map(document => document.id),
        currentRealDataState: { effectiveNow: ['工程师生成策略定义已保存并进入策略池'], notEffectiveYet: ['本策略执行适配', '对应历史数据核验与实际交易回测'] },
        canRunBacktest: false,
      };
      const serialized = JSON.stringify(published), hash = createHash('sha256').update(serialized).digest('hex');
      db.prepare('INSERT INTO strategy_pool_entries (pool_id, source_product_id, analysis_id, definition_json, definition_sha256, published_at) VALUES (?, ?, ?, ?, ?, ?)').run(published.id, product.id, strategy.analysis_id, serialized, hash, timestamp);
      db.prepare("UPDATE strategy_products SET status = 'published' WHERE id = ?").run(product.id);
      const row = db.prepare('SELECT * FROM strategy_pool_entries WHERE pool_id = ?').get(published.id);
      db.exec('COMMIT');
      return { created: true, strategy: { ...published, poolEntry: poolEntry(row) }, poolEntry: poolEntry(row) };
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  function publishStrategyProduct(productId) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare('SELECT * FROM strategy_pool_entries WHERE source_product_id = ?').get(productId);
      if (existing) {
        db.exec('COMMIT');
        return { created: false, strategy: { ...JSON.parse(existing.definition_json), poolEntry: poolEntry(existing) }, poolEntry: poolEntry(existing) };
      }
      const product = getStrategyProduct(productId);
      if (!product) throw Object.assign(Error('组合成品不存在；因子和策略骨架不能直接入池'), { status: 404 });
      const analysis = getAnalysis(product.analysisId), timestamp = new Date().toISOString();
      const definition = {
        id: `qe_${product.id}`, kind: 'assembled_strategy', name: product.name, version: product.version,
        status: 'engineer_pending_backtest',
        dataPolicy: '工程师完成因子与骨架装配后的新策略成品；确认入池不代表完成交易回测。',
        source: { module: 'quant-engineer', productId: product.id, analysisId: product.analysisId, publishedAt: timestamp },
        universe: product.definition.universe,
        portfolioRules: { ranking: product.definition.ranking, rebalance: product.definition.rebalance, entry: product.definition.entry_rule, exit: product.definition.exit_rule, risk: product.definition.risk },
        skeleton: product.definition.assembly.skeleton,
        factorBindings: product.definition.assembly.factor_bindings,
        factors: product.definition.factors,
        strategyDefinition: product.definition,
        generationMeta: analysis.result.meta || {},
        documentIds: analysis.documents.map(document => document.id),
        currentRealDataState: { effectiveNow: ['完整组合成品、因子权重与骨架快照已保存'], notEffectiveYet: ['本策略执行适配', '对应历史数据核验与实际交易回测'] },
        canRunBacktest: false,
      };
      const serialized = JSON.stringify(definition), hash = createHash('sha256').update(serialized).digest('hex');
      db.prepare('INSERT INTO strategy_pool_entries (pool_id, source_product_id, analysis_id, definition_json, definition_sha256, published_at) VALUES (?, ?, ?, ?, ?, ?)').run(definition.id, product.id, product.analysisId, serialized, hash, timestamp);
      db.prepare("UPDATE strategy_products SET status = 'published' WHERE id = ?").run(product.id);
      const published = db.prepare('SELECT * FROM strategy_pool_entries WHERE pool_id = ?').get(definition.id);
      db.exec('COMMIT');
      return { created: true, strategy: { ...definition, poolEntry: poolEntry(published) }, poolEntry: poolEntry(published) };
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  return { prepare, saveAnalysisProducts, forAnalysis, api: { getStrategyProduct, listStrategyProducts, publishStrategyProduct, publishStrategyDraft, listPoolStrategies } };
}
