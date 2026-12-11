import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { createStrategyProductStore } from './quant-engineer-product-store.mjs';

const now = () => new Date().toISOString();
const safeName = (value) => String(value || 'document').replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, '_').slice(0, 120) || 'document';
const json = (value, fallback = null) => {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
};
const id = (prefix) => `${prefix}_${randomUUID()}`;

export function createQuantEngineerDb({ platformRoot }) {
  const dataRoot = join(platformRoot, 'data', 'quant-engineer');
  const documentsRoot = join(dataRoot, 'documents');
  const databasePath = join(dataRoot, 'quant-engineer.sqlite');
  const codeArtifactsRoot = join(dataRoot, 'code-artifacts');
  mkdirSync(documentsRoot, { recursive: true });
  mkdirSync(codeArtifactsRoot, { recursive: true });

  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'text/plain',
      extension TEXT NOT NULL DEFAULT '.txt',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT NOT NULL,
      storage_path TEXT NOT NULL,
      content_text TEXT,
      source_kind TEXT NOT NULL DEFAULT 'upload',
      status TEXT NOT NULL DEFAULT 'stored',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_documents_created_at ON documents(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_documents_sha256 ON documents(sha256);

    CREATE TABLE IF NOT EXISTS analyses (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      goal TEXT,
      market TEXT,
      horizon TEXT,
      risk TEXT,
      input_chars INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'completed',
      result_json TEXT NOT NULL,
      result_hash TEXT,
      coverage_json TEXT,
      source_map_json TEXT,
      unresolved_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_analyses_created_at ON analyses(created_at DESC);

    CREATE TABLE IF NOT EXISTS analysis_documents (
      analysis_id TEXT NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      PRIMARY KEY (analysis_id, document_id)
    );

    CREATE TABLE IF NOT EXISTS factors (
      id TEXT PRIMARY KEY,
      analysis_id TEXT REFERENCES analyses(id) ON DELETE SET NULL,
      factor_key TEXT NOT NULL,
      name TEXT NOT NULL,
      formula TEXT,
      direction TEXT,
      source TEXT,
      confidence REAL,
      status TEXT NOT NULL DEFAULT 'candidate',
      factor_status TEXT NOT NULL DEFAULT 'factor_definition_only',
      executable_status TEXT NOT NULL DEFAULT 'blocked',
      contract_version TEXT NOT NULL DEFAULT 'quant-engineer.blueprint.v3',
      implementation_code TEXT,
      implementation_path TEXT,
      code_sha256 TEXT,
      definition_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_factors_created_at ON factors(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_factors_analysis_id ON factors(analysis_id);

    CREATE TABLE IF NOT EXISTS strategies (
      id TEXT PRIMARY KEY,
      analysis_id TEXT REFERENCES analyses(id) ON DELETE SET NULL,
      strategy_key TEXT NOT NULL,
      name TEXT NOT NULL,
      universe TEXT,
      ranking TEXT,
      rebalance TEXT,
      risk_constraints TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      executable_status TEXT NOT NULL DEFAULT 'blocked',
      contract_version TEXT NOT NULL DEFAULT 'quant-engineer.blueprint.v3',
      implementation_code TEXT,
      implementation_path TEXT,
      code_sha256 TEXT,
      definition_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_strategies_created_at ON strategies(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_strategies_analysis_id ON strategies(analysis_id);

    CREATE TABLE IF NOT EXISTS validations (
      id TEXT PRIMARY KEY,
      analysis_id TEXT NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
      category TEXT NOT NULL DEFAULT 'validation',
      content TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_validations_analysis_id ON validations(analysis_id);

    CREATE TABLE IF NOT EXISTS api_settings (
      key TEXT PRIMARY KEY,
      value_text TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  function ensureColumn(table, column, definition) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((item) => item.name);
    if (!columns.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
  ensureColumn('analyses', 'result_hash', 'TEXT');
  ensureColumn('analyses', 'coverage_json', 'TEXT');
  ensureColumn('analyses', 'source_map_json', 'TEXT');
  ensureColumn('analyses', 'unresolved_json', 'TEXT');
  for (const row of db.prepare('SELECT id, result_json FROM analyses WHERE result_hash IS NULL').all()) {
    try { db.prepare('UPDATE analyses SET result_hash = ? WHERE id = ?').run(resultHash(JSON.parse(row.result_json)), row.id); } catch { /* retain legacy analysis */ }
  }
  ensureColumn('factors', 'factor_status', "TEXT NOT NULL DEFAULT 'factor_definition_only'");
  ensureColumn('factors', 'executable_status', "TEXT NOT NULL DEFAULT 'blocked'");
  ensureColumn('factors', 'contract_version', "TEXT NOT NULL DEFAULT 'quant-engineer.blueprint.v3'");
  ensureColumn('factors', 'implementation_code', 'TEXT');
  ensureColumn('factors', 'implementation_path', 'TEXT');
  ensureColumn('factors', 'code_sha256', 'TEXT');
  ensureColumn('strategies', 'executable_status', "TEXT NOT NULL DEFAULT 'blocked'");
  ensureColumn('strategies', 'contract_version', "TEXT NOT NULL DEFAULT 'quant-engineer.blueprint.v3'");
  ensureColumn('strategies', 'implementation_code', 'TEXT');
  ensureColumn('strategies', 'implementation_path', 'TEXT');
  ensureColumn('strategies', 'code_sha256', 'TEXT');

  function decodePdfLiteral(value) {
    return value.replace(/\(\\([\\\\()])/g, '$1').replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t').replace(/\\([0-7]{1,3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
  }

  function extractPdfText(filePath) {
    const popplerCandidates = [
      process.env.PDFTOTEXT_PATH,
      '/Users/Admin/.cache/codex-runtimes/codex-primary-runtime/dependencies/native/poppler/poppler/bin/pdftotext',
      '/Users/Admin/.cache/codex-runtimes/codex-primary-runtime/dependencies/native/poppler/bin/pdftotext',
      'pdftotext',
    ].filter(Boolean);
    for (const executable of popplerCandidates) {
      const result = spawnSync(executable, ['-layout', filePath, '-'], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
      if (result.status === 0 && result.stdout?.trim()) return result.stdout.replace(/\u0000/g, '').trim();
    }
    let buffer;
    try { buffer = readFileSync(filePath); } catch { return null; }
    const source = buffer.toString('latin1');
    const chunks = [];
    let offset = 0;
    while (true) {
      const streamStart = source.indexOf('stream', offset);
      if (streamStart < 0) break;
      const dictionary = source.slice(Math.max(0, source.lastIndexOf('obj', streamStart - 1)), streamStart);
      const dataStart = source[streamStart + 6] === '\r' && source[streamStart + 7] === '\n' ? streamStart + 8 : streamStart + 7;
      const dataEnd = source.indexOf('endstream', dataStart);
      if (dataEnd < 0) break;
      let stream = buffer.subarray(dataStart, dataEnd);
      if (/FlateDecode/.test(dictionary)) {
        try { stream = inflateSync(stream); } catch { offset = dataEnd + 9; continue; }
      }
      const text = stream.toString('latin1');
      const pieces = [];
      for (const match of text.matchAll(/\((?:\\.|[^\\)])*\)\s*Tj/g)) pieces.push(decodePdfLiteral(match[0].replace(/\)\s*Tj$/, '').slice(1)));
      for (const match of text.matchAll(/\[(.*?)\]\s*TJ/gs)) {
        for (const item of match[1].matchAll(/\((?:\\.|[^\\)])*\)/g)) pieces.push(decodePdfLiteral(item[0].slice(1, -1)));
      }
      if (pieces.length) chunks.push(pieces.join(' '));
      offset = dataEnd + 9;
    }
    return chunks.join('\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim() || null;
  }

  const productStore = createStrategyProductStore({ db, getAnalysis, getStrategy });

  function extractDocxText(filePath) {
    const result = spawnSync('unzip', ['-p', filePath, 'word/document.xml'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (result.status !== 0 || !result.stdout) return null;
    return result.stdout
      .replace(/<w:tab\s*\/>/g, '\t')
      .replace(/<w:br\s*\/>/g, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/\s+/g, ' ')
      .trim() || null;
  }

  function extractLegacyDocText(filePath) {
    const candidates = [process.env.ANTIWORD_PATH, 'antiword'].filter(Boolean);
    for (const executable of candidates) {
      const result = spawnSync(executable, [filePath], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      if (result.status === 0 && result.stdout?.trim()) return result.stdout.replace(/\u0000/g, '').trim();
    }
    return null;
  }

  function extractWithPython(filePath) {
    const helper = join(platformRoot, '..', '..', 'tools', 'extract_document_text.py');
    if (!existsSync(helper)) return null;
    const executable = process.env.PYTHON || 'python3';
    const result = spawnSync(executable, [helper, filePath], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
    if (result.status === 0 && result.stdout?.trim()) return result.stdout.replace(/\u0000/g, '').trim();
    return null;
  }

  function extractDocumentText(filePath, extension) {
    const normalized = String(extension || extname(filePath)).toLowerCase();
    if (normalized === '.pdf') return extractPdfText(filePath);
    if (normalized === '.docx') return extractDocxText(filePath);
    if (normalized === '.doc') return extractLegacyDocText(filePath) || extractWithPython(filePath);
    if (['.xlsx', '.xls', '.pptx', '.ppt'].includes(normalized)) return extractWithPython(filePath);
    if (['.txt', '.md', '.csv', '.json', '.log'].includes(normalized)) {
      try { return readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim() || null; } catch { return null; }
    }
    return null;
  }

  function resultHash(result) {
    return createHash('sha256').update(JSON.stringify(result || {})).digest('hex');
  }

  function factorSignature(factor) {
    return createHash('sha256').update(JSON.stringify({ name: String(factor.name || '').trim().toLowerCase(), formula: String(factor.formula || factor.expression || '').replace(/\s+/g, ' ').trim().toLowerCase(), data: factor.data_requirements || factor.input_fields || [] })).digest('hex');
  }

  function strategySignature(strategy) {
    return createHash('sha256').update(JSON.stringify({ name: String(strategy.name || '').trim().toLowerCase(), ranking: strategy.ranking || '', factors: strategy.factor_inputs || strategy.factors || [], entry: strategy.entry_rule || '', exit: strategy.exit_rule || '' })).digest('hex');
  }

  function documentRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      name: row.original_name,
      storedName: row.stored_name,
      mimeType: row.mime_type,
      extension: row.extension,
      sizeBytes: row.size_bytes,
      sha256: row.sha256,
      storagePath: row.storage_path,
      sourceKind: row.source_kind,
      status: row.status,
      hasText: Boolean(row.content_text),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function saveDocument(input = {}) {
    const documentId = input.id || id('doc');
    const originalName = String(input.originalName || input.name || `资料-${documentId}.txt`);
    const extension = extname(originalName).toLowerCase() || (input.contentBase64 ? '.bin' : '.txt');
    const mimeType = String(input.mimeType || 'application/octet-stream');
    const buffer = input.contentBase64
      ? Buffer.from(String(input.contentBase64).replace(/^data:[^;]+;base64,/, ''), 'base64')
      : Buffer.from(String(input.contentText || ''), 'utf8');
    const contentText = input.contentText != null ? String(input.contentText) : null;
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const storedName = `${documentId}${extension}`;
    const storagePath = join(documentsRoot, storedName);
    const timestamp = now();

    const existing = db.prepare('SELECT * FROM documents WHERE id = ?').get(documentId);
    if (existing && input.contentBase64 == null && input.contentText == null) return { ...documentRow(existing), contentText: existing.content_text || null };
    const finalStoredName = existing?.stored_name || storedName;
    const finalStoragePath = existing?.storage_path || storagePath;
    writeFileSync(finalStoragePath, buffer);
    const extractedText = contentText || extractDocumentText(finalStoragePath, extension);
    const finalContentText = extractedText || contentText;
    if (existing) {
      db.prepare(`UPDATE documents SET original_name = ?, mime_type = ?, extension = ?, size_bytes = ?, sha256 = ?, storage_path = ?, content_text = ?, source_kind = ?, status = 'stored', updated_at = ? WHERE id = ?`).run(
        originalName,
        mimeType,
        extension,
        buffer.length || Number(input.sizeBytes || 0),
        sha256,
        finalStoragePath,
        finalContentText,
        String(input.sourceKind || existing.source_kind || 'upload'),
        timestamp,
        documentId,
      );
    } else {
      db.prepare(`
        INSERT INTO documents (id, original_name, stored_name, mime_type, extension, size_bytes, sha256, storage_path, content_text, source_kind, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'stored', ?, ?)
      `).run(
        documentId,
        originalName,
        finalStoredName,
        mimeType,
        extension,
        buffer.length || Number(input.sizeBytes || 0),
        sha256,
        finalStoragePath,
        finalContentText,
        String(input.sourceKind || 'upload'),
        timestamp,
        timestamp,
      );
    }
    const savedRow = db.prepare('SELECT * FROM documents WHERE id = ?').get(documentId);
    return { ...documentRow(savedRow), contentText: savedRow.content_text || null };
  }

  function writeCodeArtifact(kind, analysisId, key, code) {
    if (!code || typeof code !== 'string' || !code.trim()) return null;
    const clean = safeName(`${analysisId}__${key || kind}`);
    const filePath = join(codeArtifactsRoot, `${clean}.py`);
    writeFileSync(filePath, `${code.trim()}\n`, 'utf8');
    return filePath;
  }

  function saveAnalysis(input = {}) {
    const result = input.result || {};
    const analysisId = input.id || id('analysis');
    const timestamp = now();
    const strategy = result.strategy || {};
    const title = String(input.title || strategy.name || '量化工程分析');
    const options = input.options || {};
    const factorRows = Array.isArray(result.factors) ? result.factors : [];
    const strategyRows = Array.isArray(result.strategies) ? result.strategies : (result.strategy && Object.keys(result.strategy).length ? [result.strategy] : []);
    const validationRows = Array.isArray(result.validation) ? result.validation : [];
    const documentIds = Array.isArray(input.documentIds) ? input.documentIds.filter(Boolean) : [];
    const existingFactorSignatures = new Set(db.prepare('SELECT definition_json FROM factors').all().map((row) => { const value = json(row.definition_json, {}); return factorSignature(value); }));
    const existingStrategySignatures = new Set(db.prepare('SELECT definition_json FROM strategies').all().map((row) => { const value = json(row.definition_json, {}); return strategySignature(value); }));
    const analysisHash = resultHash(result);
    const completedProducts = productStore.prepare(result);

    db.exec('BEGIN');
    try {
      db.prepare(`INSERT INTO analyses (id, title, goal, market, horizon, risk, input_chars, status, result_json, result_hash, coverage_json, source_map_json, unresolved_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?)`)
        .run(analysisId, title, options.goal || null, options.market || null, options.horizon || null, options.risk || null, Number(result.meta?.chars || input.material?.length || 0), JSON.stringify(result), analysisHash, JSON.stringify(result.coverage || {}), JSON.stringify(result.source_map || []), JSON.stringify(result.coverage?.unresolved || []), timestamp, timestamp);
      const link = db.prepare('INSERT OR IGNORE INTO analysis_documents (analysis_id, document_id) VALUES (?, ?)');
      for (const documentId of documentIds) link.run(analysisId, documentId);
      const factorInsert = db.prepare(`INSERT INTO factors (id, analysis_id, factor_key, name, formula, direction, source, confidence, status, factor_status, executable_status, contract_version, implementation_code, implementation_path, code_sha256, definition_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'candidate', ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const seenFactorSignatures = new Set();
      for (const factor of factorRows) {
        const signature = factorSignature(factor);
        if (existingFactorSignatures.has(signature) || seenFactorSignatures.has(signature)) continue;
        seenFactorSignatures.add(signature);
        const factorId = id('factor');
        const implementation = factor.implementation || factor.execution || {};
        const code = implementation.code || factor.code || null;
        const implementationPath = writeCodeArtifact('factor', analysisId, factor.id || factor.key || factor.name || factorId, code);
        const executableStatus = code && factor.executable_status === 'ready' ? 'ready' : 'blocked';
        const factorStatus = executableStatus === 'ready' ? 'factor_runnable' : 'factor_definition_only';
        const definition = { ...factor, implementation_path: implementationPath, factor_status: factorStatus, executable_status: executableStatus };
        factorInsert.run(factorId, analysisId, String(factor.id || factor.key || factor.name || factorId), String(factor.name || '未命名因子'), factor.formula || factor.expression || null, factor.direction || null, factor.source || null, factor.confidence == null ? null : Number(factor.confidence), factorStatus, executableStatus, String(factor.contract_version || 'quant-engineer.blueprint.v3'), code, implementationPath, code ? createHash('sha256').update(code).digest('hex') : null, JSON.stringify(definition), timestamp, timestamp);
      }
      const seenStrategySignatures = new Set();
      for (const strategy of strategyRows) {
        const signature = strategySignature(strategy);
        if (existingStrategySignatures.has(signature) || seenStrategySignatures.has(signature)) continue;
        seenStrategySignatures.add(signature);
        const strategyId = id('strategy');
        const implementation = strategy.implementation || strategy.execution || {};
        const code = implementation.code || strategy.code || null;
        const implementationPath = writeCodeArtifact('strategy', analysisId, strategy.id || strategy.key || strategy.name || strategyId, code);
        const executableStatus = code && strategy.executable_status === 'ready' ? 'ready' : 'blocked';
        const definition = { ...strategy, implementation_path: implementationPath, executable_status: executableStatus };
        db.prepare(`INSERT INTO strategies (id, analysis_id, strategy_key, name, universe, ranking, rebalance, risk_constraints, status, executable_status, contract_version, implementation_code, implementation_path, code_sha256, definition_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(strategyId, analysisId, String(strategy.id || strategy.key || strategy.name || strategyId), String(strategy.name || title), strategy.universe || null, strategy.ranking || null, strategy.rebalance || null, strategy.risk || null, executableStatus, String(strategy.contract_version || 'quant-engineer.blueprint.v3'), code, implementationPath, code ? createHash('sha256').update(code).digest('hex') : null, JSON.stringify(definition), timestamp, timestamp);
      }
      productStore.saveAnalysisProducts(analysisId, completedProducts, timestamp);
      const validationInsert = db.prepare(`INSERT INTO validations (id, analysis_id, category, content, priority, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)`);
      validationRows.forEach((content, index) => validationInsert.run(id('validation'), analysisId, index < 2 ? 'data' : 'backtest', String(content), index, timestamp));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return getAnalysis(analysisId);
  }

  function getAnalysis(analysisId) {
    const row = db.prepare('SELECT * FROM analyses WHERE id = ?').get(analysisId);
    if (!row) return null;
    const factors = db.prepare('SELECT * FROM factors WHERE analysis_id = ? ORDER BY created_at, id').all(analysisId).map((item) => ({ ...item, definition: json(item.definition_json, {}) }));
    const strategies = db.prepare('SELECT * FROM strategies WHERE analysis_id = ? ORDER BY created_at, id').all(analysisId).map((item) => ({ ...item, definition: json(item.definition_json, {}) }));
    const validations = db.prepare('SELECT * FROM validations WHERE analysis_id = ? ORDER BY priority, created_at').all(analysisId);
    const documents = db.prepare(`SELECT d.* FROM documents d JOIN analysis_documents ad ON ad.document_id = d.id WHERE ad.analysis_id = ? ORDER BY d.created_at`).all(analysisId).map(documentRow);
    return { id: row.id, title: row.title, goal: row.goal, market: row.market, horizon: row.horizon, risk: row.risk, inputChars: row.input_chars, status: row.status, result: json(row.result_json, {}), createdAt: row.created_at, updatedAt: row.updated_at, documents, factors, strategies, validations, ...productStore.forAnalysis(analysisId) };
  }

  function deleteDocument(documentId) {
    const row = db.prepare('SELECT * FROM documents WHERE id = ?').get(documentId);
    if (!row) return null;
    const relatedAnalyses = db.prepare('SELECT COUNT(*) AS count FROM analysis_documents WHERE document_id = ?').get(documentId).count;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM documents WHERE id = ?').run(documentId);
      if (row.storage_path && existsSync(row.storage_path)) unlinkSync(row.storage_path);
      db.exec('COMMIT');
      try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch { /* cleanup is already committed */ }
      return { ...documentRow(row), relatedAnalyses: Number(relatedAnalyses), derivedRecordsRetained: true };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw error;
    }
  }

  function getDocument(documentId) {
    const row = db.prepare('SELECT * FROM documents WHERE id = ?').get(documentId);
    if (!row) return null;
    return { ...documentRow(row), contentText: row.content_text || null };
  }

  function deleteFactor(factorId) {
    const row = db.prepare('SELECT * FROM factors WHERE id = ?').get(factorId);
    if (!row) return null;
    db.prepare('DELETE FROM factors WHERE id = ?').run(factorId);
    return { id: row.id, name: row.name, analysisId: row.analysis_id };
  }

  function deleteStrategy(strategyId) {
    const row = db.prepare('SELECT * FROM strategies WHERE id = ?').get(strategyId);
    if (!row) return null;
    db.prepare('DELETE FROM strategies WHERE id = ?').run(strategyId);
    return { id: row.id, name: row.name, analysisId: row.analysis_id };
  }

  function getFactor(factorId) {
    const row = db.prepare('SELECT * FROM factors WHERE id = ?').get(factorId);
    if (!row) return null;
    return { ...row, definition: json(row.definition_json, {}) };
  }

  function getStrategy(strategyId) {
    const row = db.prepare('SELECT * FROM strategies WHERE id = ?').get(strategyId);
    if (!row) return null;
    return { ...row, definition: json(row.definition_json, {}) };
  }

  function hasAnalysisHash(hash) {
    return Boolean(hash && db.prepare('SELECT 1 FROM analyses WHERE result_hash = ? LIMIT 1').get(hash));
  }

  function factorDuplicateSignatures() {
    const rows = db.prepare('SELECT id, definition_json FROM factors').all();
    const counts = new Map();
    for (const row of rows) counts.set(factorSignature(json(row.definition_json, {})), (counts.get(factorSignature(json(row.definition_json, {}))) || 0) + 1);
    return new Map(rows.map((row) => [row.id, counts.get(factorSignature(json(row.definition_json, {}))) > 1]));
  }

  function overview() {
    const count = (table) => Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count);
    const documents = db.prepare('SELECT * FROM documents ORDER BY created_at DESC LIMIT 8').all().map(documentRow);
    const analyses = db.prepare('SELECT id, title, input_chars, status, created_at, updated_at FROM analyses ORDER BY created_at DESC LIMIT 8').all().map((item) => ({ id: item.id, title: item.title, inputChars: item.input_chars, status: item.status, createdAt: item.created_at, updatedAt: item.updated_at }));
    const factors = db.prepare('SELECT id, factor_key, name, formula, direction, source, confidence, status, factor_status, executable_status, contract_version, implementation_path, analysis_id, created_at FROM factors ORDER BY created_at DESC').all();
    const strategies = db.prepare('SELECT id, strategy_key, name, universe, ranking, rebalance, risk_constraints, status, executable_status, contract_version, implementation_path, analysis_id, created_at FROM strategies ORDER BY created_at DESC').all();
    return {
      database: { engine: 'SQLite', path: databasePath, documentsPath: documentsRoot, schemaVersion: 3 },
      counts: { documents: count('documents'), analyses: count('analyses'), factors: count('factors'), strategies: count('strategies'), validations: count('validations') },
      documents,
      analyses,
      factors,
      strategies,
    };
  }

  function list(kind, limit = null) {
    const hasLimit = limit !== null && limit !== undefined && String(limit) !== '';
    const safeLimit = hasLimit ? Math.max(Number(limit) || 1, 1) : null;
    const suffix = hasLimit ? ' LIMIT ?' : '';
    const args = hasLimit ? [safeLimit] : [];
    if (kind === 'documents') return db.prepare(`SELECT * FROM documents ORDER BY created_at DESC${suffix}`).all(...args).map(documentRow);
    if (kind === 'factors') return db.prepare(`SELECT id, factor_key, name, formula, direction, source, confidence, status, factor_status, executable_status, contract_version, implementation_path, analysis_id, created_at, updated_at FROM factors ORDER BY created_at DESC${suffix}`).all(...args);
    if (kind === 'strategies') return db.prepare(`SELECT id, strategy_key, name, universe, ranking, rebalance, risk_constraints, status, executable_status, contract_version, implementation_path, analysis_id, created_at, updated_at FROM strategies ORDER BY created_at DESC${suffix}`).all(...args);
    if (kind === 'analyses') return db.prepare(`SELECT id, title, goal, market, horizon, risk, input_chars, status, created_at, updated_at FROM analyses ORDER BY created_at DESC${suffix}`).all(...args);
    return [];
  }

  // Older local uploads may contain an absolute workstation path. Rebind them to
  // the server's document directory before extracting text or serving downloads.
  for (const row of db.prepare('SELECT id, stored_name, storage_path FROM documents').all()) {
    if (row.storage_path && existsSync(row.storage_path)) continue;
    const rebound = row.stored_name ? join(documentsRoot, row.stored_name) : null;
    if (rebound && existsSync(rebound)) db.prepare('UPDATE documents SET storage_path = ?, updated_at = ? WHERE id = ?').run(rebound, now(), row.id);
  }
  for (const row of db.prepare("SELECT id, storage_path, extension FROM documents WHERE content_text IS NULL OR TRIM(content_text) = ''").all()) {
    if (!row.storage_path || !existsSync(row.storage_path)) continue;
    const extracted = extractDocumentText(row.storage_path, row.extension);
    if (extracted) db.prepare('UPDATE documents SET content_text = ?, updated_at = ? WHERE id = ?').run(extracted, now(), row.id);
  }

  // Repair older records created before code artifacts were persisted.
  for (const table of ['factors', 'strategies']) {
    const rows = db.prepare(`SELECT id, definition_json, implementation_code, implementation_path FROM ${table} WHERE implementation_code IS NULL OR TRIM(implementation_code) = '' OR implementation_path IS NULL OR TRIM(implementation_path) = ''`).all();
    const update = db.prepare(`UPDATE ${table} SET implementation_code = ?, implementation_path = ?, updated_at = ? WHERE id = ?`);
    for (const row of rows) {
      try {
        const definition = JSON.parse(row.definition_json || '{}');
        const implementation = definition.implementation || definition.execution || {};
        const code = implementation.code || definition.code || '';
        const key = definition.id || definition.key || definition.name || row.id;
        const artifact = writeCodeArtifact(table === 'factors' ? 'factor' : 'strategy', definition.analysis_id || 'legacy', key, code);
        if (code && artifact) update.run(code, artifact, now(), row.id);
      } catch { /* legacy record remains explicitly unavailable */ }
    }
  }

  // Reconcile historical analyses after validator improvements. This repairs
  // saved product candidates without rerunning the external model.
  for (const row of db.prepare('SELECT id, result_json FROM analyses WHERE result_json LIKE ?').all('%strategy_products%')) {
    try {
      const result = JSON.parse(row.result_json);
      const existing = Number(db.prepare('SELECT COUNT(*) AS count FROM strategy_products WHERE analysis_id = ?').get(row.id).count);
      if (Array.isArray(result.strategy_products) && result.strategy_products.length && existing === 0) {
        productStore.saveAnalysisProducts(row.id, productStore.prepare(result), now());
      }
    } catch { /* preserve the original analysis; the issue remains visible */ }
  }

  return {
    databasePath,
    documentsRoot,
    saveDocument,
    deleteDocument,
    getDocument,
    deleteFactor,
    deleteStrategy,
    getFactor,
    getStrategy,
    ...productStore.api,
    saveAnalysis,
    getAnalysis,
    hasAnalysisHash,
    overview,
    list,
    close: () => db.close(),
  };
}
