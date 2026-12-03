import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createQuantEngineerDb } from '../quant-engineer-db.mjs';

test('quant engineering database stores documents and analysis assets separately', () => {
  const root = mkdtempSync(join(tmpdir(), 'mquant-quant-engineer-'));
  const database = createQuantEngineerDb({ platformRoot: root });
  try {
    const document = database.saveDocument({ originalName: 'research.txt', mimeType: 'text/plain', contentText: '收入增长和现金流改善', sourceKind: 'test' });
    const updatedDocument = database.saveDocument({ id: document.id, originalName: 'research.txt', mimeType: 'text/plain', contentText: '收入增长、现金流改善和库存周转', sourceKind: 'test' });
    assert.equal(updatedDocument.id, document.id);
    assert.equal(database.overview().counts.documents, 1);

    const analysis = database.saveAnalysis({
      material: '收入增长和现金流改善',
      options: { goal: 'factor_strategy', market: '中国 A 股', horizon: '月频', risk: '稳健' },
      documentIds: [document.id],
      result: {
        meta: { chars: 11 },
        insights: ['可量化'],
        factors: [{ id: 'TEST_FACTOR', name: '盈利质量', formula: '现金流/利润', direction: '正向', source: '财报', confidence: '0.9' }],
        strategy: { name: '质量策略', universe: '中国 A 股', ranking: '盈利质量', rebalance: '月频', risk: '稳健' },
        validation: ['检查财报口径'],
      },
    });
    const overview = database.overview();
    assert.equal(analysis.documents[0].id, document.id);
    assert.equal(analysis.factors.length, 1);
    assert.equal(analysis.strategies.length, 1);
    assert.equal(analysis.validations.length, 1);
    assert.deepEqual(overview.counts, { documents: 1, analyses: 1, factors: 1, strategies: 1, validations: 1 });
    assert.equal(database.list('documents')[0].name, 'research.txt');
    assert.equal(database.list('factors')[0].name, '盈利质量');
    assert.equal(database.list('strategies')[0].name, '质量策略');
    const second = database.saveAnalysis({ material: 'same', documentIds: [], result: { meta: { chars: 4 }, factors: [{ id: 'DUP', name: '盈利质量', formula: '现金流/利润', direction: '正向', implementation: { code: 'return x' } }], strategy: { name: '质量策略', ranking: '盈利质量', implementation: { code: 'return signals' } }, validation: [] } });
    assert.equal(database.overview().counts.factors, 1);
    assert.equal(database.overview().counts.strategies, 1);
    assert.equal(database.hasAnalysisHash('missing'), false);
    assert.ok(second.id);
    assert.equal(database.getFactor(analysis.factors[0].id).definition.name, '盈利质量');
    assert.equal(database.getStrategy(analysis.strategies[0].id).definition.name, '质量策略');
    const deleted = database.deleteDocument(document.id);
    assert.equal(deleted.name, 'research.txt');
    assert.equal(deleted.relatedAnalyses, 1);
    assert.equal(deleted.derivedRecordsRetained, true);
    assert.equal(database.overview().counts.documents, 0);
    assert.equal(database.getAnalysis(analysis.id).factors.length, 1);
    assert.equal(database.getAnalysis(analysis.id).strategies.length, 1);
  } finally {
    database.close();
    rmSync(root, { recursive: true, force: true });
  }
});
