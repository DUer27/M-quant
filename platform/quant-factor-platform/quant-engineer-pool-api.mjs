export function createQuantEngineerPoolApi({ database, sendJson, readJsonBody }) {
  return async function handleQuantEngineerPoolApi(req, res, pathname) {
    if (req.method === 'GET' && pathname === '/quant-engineer-api/strategy-pool-contract') {
      sendJson(res, {
        version: 'quant-engineer-product-pool.v1',
        publish: { method: 'POST', path: '/quant-engineer-api/strategies/{strategyId}/publish', body: { confirmed: true } },
        inputKind: 'engineer_strategy_or_assembled_strategy',
        lists: ['/strategy-api/definitions', '/strategy-backtest-api/strategies', '/strategy-backtest-api/database'],
        idempotent: true,
        note: '工程师生成并保存策略后可直接确认入池；组合成品仍支持单独确认发布。',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/quant-engineer-api/strategy-products') {
      sendJson(res, database.listStrategyProducts());
      return true;
    }
    const direct = pathname.match(/^\/quant-engineer-api\/strategies\/([^/]+)\/publish$/);
    if (direct && req.method === 'POST') {
      try {
        if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) { sendJson(res, { error: '只允许从本平台确认策略入池' }, 403); return true; }
        const body = await readJsonBody(req);
        if (!body || body.confirmed !== true || Object.keys(body).some(key => key !== 'confirmed')) { sendJson(res, { error: '仅接受 { confirmed: true }' }, 400); return true; }
        const result = database.publishStrategyDraft(decodeURIComponent(direct[1]));
        sendJson(res, result, result.created ? 201 : 200);
      } catch (error) { sendJson(res, { error: error.message || '策略入池失败' }, error.status || 500); }
      return true;
    }
    const match = pathname.match(/^\/quant-engineer-api\/strategy-products\/([^/]+)(\/publish)?$/);
    if (!match || !['GET', 'POST'].includes(req.method)) return false;
    try {
      const productId = decodeURIComponent(match[1]);
      if (req.method === 'GET' && !match[2]) {
        const product = database.getStrategyProduct(productId);
        sendJson(res, product || { error: '组合成品不存在' }, product ? 200 : 404);
        return true;
      }
      if (req.method !== 'POST' || !match[2]) return false;
      if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) {
        sendJson(res, { error: '只允许从本平台确认组合策略入池' }, 403);
        return true;
      }
      const body = await readJsonBody(req);
      if (!body || Array.isArray(body) || body.confirmed !== true || Object.keys(body).some(key => key !== 'confirmed')) {
        sendJson(res, { error: '仅接受 { confirmed: true }，组合成品从服务端读取' }, 400);
        return true;
      }
      const result = database.publishStrategyProduct(productId);
      sendJson(res, result, result.created ? 201 : 200);
    } catch (error) {
      sendJson(res, { error: error.message || '组合策略入池失败' }, error.status || (error instanceof SyntaxError || error instanceof URIError || error instanceof TypeError ? 400 : 500));
    }
    return true;
  };
}
