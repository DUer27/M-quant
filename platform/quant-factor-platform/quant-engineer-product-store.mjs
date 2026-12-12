import { createHash, randomUUID } from 'node:crypto';
import { buildCompletedStrategyProducts } from './quant-engineer-product.mjs';
import { assessAssembledExecution } from './backtest/assembled-contract.mjs';
import {isPythonStrategy,describePythonStrategy} from './backtest/python-contract.mjs';
const readiness=definition=>isPythonStrategy(definition)?describePythonStrategy(definition):assessAssembledExecution(definition);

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
  const sourceDocuments = analysisId => db.prepare('SELECT d.id, d.original_name AS name, d.mime_type AS mimeType, d.size_bytes AS sizeBytes, d.created_at AS createdAt FROM documents d JOIN analysis_documents ad ON ad.document_id = d.id WHERE ad.analysis_id = ? ORDER BY d.created_at, d.id').all(analysisId);
  const rowToProduct = row => {
    const definition = JSON.parse(row.definition_json);
    return { id: row.id, analysisId: row.analysis_id, productKey: row.product_key, name: row.name, version: row.version, status: row.status, definition, sourceDocuments: sourceDocuments(row.analysis_id), executionReadiness: readiness(definition), poolEntry: poolEntry(db.prepare('SELECT * FROM strategy_pool_entries WHERE source_product_id = ?').get(row.id)), createdAt: row.created_at };
  };
  const getStrategyProduct = productId => { const row = db.prepare('SELECT * FROM strategy_products WHERE id = ?').get(productId); return row ? rowToProduct(row) : null; };
  const listStrategyProducts = () => db.prepare('SELECT * FROM strategy_products ORDER BY created_at DESC, id').all().map(rowToProduct).filter(product => isPythonStrategy(product.definition)||product.definition?.kind === 'assembled_strategy' && product.definition?.assembly?.status === 'completed');
  const listPoolStrategies = () => db.prepare('SELECT * FROM strategy_pool_entries ORDER BY published_at, pool_id').all().map(row => ({ ...JSON.parse(row.definition_json), poolEntry: poolEntry(row) })).filter(strategy => isPythonStrategy(strategy)||strategy.kind === 'assembled_strategy' && strategy.strategyDefinition?.assembly?.status === 'completed');

  function prepare(result) {
    return buildCompletedStrategyProducts(result, result.strategy_products?.length ? {
      factors: db.prepare('SELECT id, definition_json FROM factors').all().map(row => ({ id: row.id, definition: JSON.parse(row.definition_json) })),
      skeletons: db.prepare('SELECT id, definition_json FROM strategies').all().map(row => ({ id: row.id, definition: JSON.parse(row.definition_json) })),
    } : {});
  }

  function saveAnalysisProducts(analysisId, prepared, timestamp) {
    const insert = db.prepare('INSERT OR IGNORE INTO strategy_products (id, analysis_id, product_key, name, version, definition_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const product of prepared.accepted) insert.run(`product_${randomUUID()}`, analysisId, product.productKey, product.name, product.version, JSON.stringify(product.definition), timestamp);
    db.prepare('UPDATE analyses SET product_validation_json = ? WHERE id = ?').run(JSON.stringify(prepared.issues), analysisId);
  }

  function forAnalysis(analysisId) {
    return {
      strategyProducts: db.prepare('SELECT * FROM strategy_products WHERE analysis_id = ? ORDER BY created_at, id').all(analysisId).map(rowToProduct),
      productIssues: JSON.parse(db.prepare('SELECT product_validation_json FROM analyses WHERE id = ?').get(analysisId)?.product_validation_json || '[]'),
    };
  }

  function deleteStrategyProduct(productId) {
    const row = db.prepare('SELECT * FROM strategy_products WHERE id = ?').get(productId);
    if (!row) throw Object.assign(Error('完整策略不存在'), { status: 404 });
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM strategy_pool_entries WHERE source_product_id = ?').run(productId);
      db.prepare('DELETE FROM strategy_products WHERE id = ?').run(productId);
      db.exec('COMMIT');
      return { deleted: true, id: productId, name: row.name, sourceDocuments: sourceDocuments(row.analysis_id) };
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
      const python=isPythonStrategy(product.definition);
      const definition = python?{
        id:`qe_${product.id}`,kind:'python_strategy',name:product.name,version:product.version,status:'engineer_pending_backtest',
        source:{module:'quant-engineer',productId:product.id,analysisId:product.analysisId,publishedAt:timestamp},
        strategyDefinition:product.definition,executionReadiness:product.executionReadiness,canRunBacktest:false,
        dataPolicy:'完整Python源码已冻结；实际运行时检查环境、依赖、数据及交易接口。',
        generationMeta:analysis.result.meta||{},documentIds:analysis.documents.map(document=>document.id),
      }:{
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
        executionReadiness: product.executionReadiness,
        currentRealDataState: { effectiveNow: ['完整组合成品、因子权重与骨架快照已保存', ...(product.executionReadiness.localAdapterReady ? ['已登记骨架的结构化执行配置与信号适配器'] : [])], notEffectiveYet: [...(product.executionReadiness.localAdapterReady ? [] : ['本策略执行适配']), '对应历史数据核验与实际交易回测'] },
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
  return { prepare, saveAnalysisProducts, forAnalysis, api: { getStrategyProduct, listStrategyProducts, publishStrategyProduct, deleteStrategyProduct, listPoolStrategies } };
}
