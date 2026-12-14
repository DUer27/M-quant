import { ASSEMBLED_EXECUTION_CONTRACT, assessAssembledExecution } from './backtest/assembled-contract.mjs';
import {isPythonStrategy,describePythonStrategy,PYTHON_CONTRACT} from './backtest/python-contract.mjs';

export function createQuantEngineerPoolApi({ database, sendJson, readJsonBody }) {
  return async function handleQuantEngineerPoolApi(req, res, pathname) {
    if (req.method === 'GET' && pathname === '/quant-engineer-api/execution-contract') {
      sendJson(res, ASSEMBLED_EXECUTION_CONTRACT);
      return true;
    }
    if (req.method === 'GET' && pathname === '/quant-engineer-api/strategy-pool-contract') {
      sendJson(res, {
        version: 'quant-engineer-product-pool.v1',
        publish: { method: 'POST', path: '/quant-engineer-api/strategy-products/{productId}/publish', body: { confirmed: true } },
        inputKind: 'python_strategy',
        contractVersion: PYTHON_CONTRACT,
        inputKinds: ['python_strategy', 'assembled_strategy'],
        lists: ['/strategy-api/definitions', '/strategy-backtest-api/strategies', '/strategy-backtest-api/database'],
        idempotent: true,
        note: '默认生成 Python 日线策略，确认后发布。已保存的组合策略仍可入池。',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/quant-engineer-api/strategy-products') {
      sendJson(res, database.listStrategyProducts());
      return true;
    }
    const match = pathname.match(/^\/quant-engineer-api\/strategy-products\/([^/]+)(\/(?:publish|execution))?$/);
    if (!match || !['GET', 'POST', 'DELETE'].includes(req.method)) return false;
    try {
      const productId = decodeURIComponent(match[1]);
      if (req.method === 'DELETE' && !match[2]) {
        if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) { sendJson(res, { error: '只允许从本平台删除完整策略' }, 403); return true; }
        sendJson(res, database.deleteStrategyProduct(productId));
        return true;
      }
      if (req.method === 'GET' && match[2] === '/execution') {
        const product = database.getStrategyProduct(productId);
        sendJson(res, product ? { productId, ...(isPythonStrategy(product.definition)?describePythonStrategy(product.definition):assessAssembledExecution(product.definition)), scope: isPythonStrategy(product.definition)?'python_daily_source_execution':ASSEMBLED_EXECUTION_CONTRACT.scope } : { error: '组合成品不存在' }, product ? 200 : 404);
        return true;
      }
      if (req.method === 'GET' && !match[2]) {
        const product = database.getStrategyProduct(productId);
        sendJson(res, product || { error: '组合成品不存在' }, product ? 200 : 404);
        return true;
      }
      if (req.method !== 'POST' || match[2] !== '/publish') return false;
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
