import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createStrategyBacktestService } from '../platform/quant-factor-platform/backtest/service.mjs';

test('旧结果列表及复算接口均移除，参数校验不能产生收益或成交', async () => {
  const sendJson = (res, data, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
  const handler = createStrategyBacktestService({ sendJson, readJsonBody: async (req) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks).toString() || '{}');
  } });
  const server = createServer(async (req, res) => { if (!await handler(req, res, new URL(req.url, 'http://localhost').pathname)) sendJson(res, {}, 404); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/strategy-backtest-api`;
  try {
    assert.equal((await fetch(`${base}/local-results`)).status, 404);
    for (const body of [{ localResultId: 'position_stress_latest.json' }, { input: { daily: [{ date: '2025-01-01', nav: 1 }] } }]) {
      const response = await fetch(`${base}/calculate`, { method: 'POST', body: JSON.stringify(body) });
      assert.equal(response.status, 404);
      const data = await response.json();
      assert.equal(data.metrics, undefined);
      assert.equal(data.series, undefined);
    }
    const spec = await (await fetch(`${base}/spec`)).json();
    assert.equal(spec.resultSource, 'strategy_execution_only');
    assert.equal(spec.canCalculateMetrics, false);
    assert.equal(spec.canRunBacktest, false);
    const valid = await fetch(`${base}/validate-config`, { method: 'POST', body: '{}' });
    assert.equal(valid.status, 200);
    assert.equal((await valid.json()).metrics, undefined);
    const empty = await (await fetch(`${base}/result-contract`)).json();
    assert.equal(empty.status, 'not_run');
    assert.ok(Object.values(empty.metrics).every((v) => v === null));
    assert.deepEqual(empty.fills, []);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
