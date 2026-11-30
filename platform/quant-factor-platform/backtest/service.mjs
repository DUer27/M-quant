import { CONTRACT_VERSION, DEFAULT_BACKTEST_CONFIG, FIRST_STRATEGY_SPEC, METRIC_DEFINITIONS, MODULE_INTERFACES, IMPLEMENTATION_PHASES, FRAMEWORK_PLAN } from './spec.mjs';
import { prepareBacktestConfig, createResultContract } from './contracts.mjs';
import { createProjectStrategyCatalog } from './strategy-catalog.mjs';
import { describeStrategyAdapterContract } from './adapters/index.mjs';
import { createShortBacktestService } from './short-service.mjs';

export function createStrategyBacktestService({ sendJson, readJsonBody, projectRoot, getLiveStrategies, getDefinitions }) {
  const catalog=projectRoot?createProjectStrategyCatalog({projectRoot,getLiveStrategies,getDefinitions}):null;
  const short=projectRoot?createShortBacktestService({projectRoot}):null;
  return async function handleStrategyBacktestApi(req, res, pathname) {
    if (!pathname.startsWith('/strategy-backtest-api/')) return false;
    try {
      if(req.method==='GET'&&pathname==='/strategy-backtest-api/adapter-contract'){
        sendJson(res,describeStrategyAdapterContract());return true;
      }
      if(pathname.startsWith('/strategy-backtest-api/short/')){
        if(!short){sendJson(res,{error:'短区间执行器尚未连接项目目录'},503);return true;}
        if(req.method==='POST'&&req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host){sendJson(res,{error:'只允许从本平台运行或取消回测'},403);return true;}
        const route=pathname.slice('/strategy-backtest-api/short/'.length);
        if(req.method==='GET'&&route==='spec'){sendJson(res,short.spec());return true;}
        if(req.method==='GET'&&route==='runs'){sendJson(res,{runs:short.list()});return true;}
        if(req.method==='POST'&&route==='runs'){sendJson(res,short.create(await readJsonBody(req)),202);return true;}
        const match=route.match(/^runs\/([a-f0-9-]{36})(?:\/(result|cancel))?$/);
        if(match&&req.method==='GET'&&!match[2]){sendJson(res,short.get(match[1]));return true;}
        if(match&&req.method==='GET'&&match[2]==='result'){sendJson(res,short.result(match[1]));return true;}
        if(match&&req.method==='POST'&&match[2]==='cancel'){sendJson(res,await short.cancel(match[1]));return true;}
        sendJson(res,{error:'短区间接口不存在'},404);return true;
      }
      if(req.method==='GET'&&pathname==='/strategy-backtest-api/strategies'){
        sendJson(res,catalog?catalog.list():{strategies:[],canRunBacktest:false});return true;
      }
      if(req.method==='POST'&&pathname==='/strategy-backtest-api/preflight'){
        if(req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host){sendJson(res,{error:'只允许从本平台检查策略数据'},403);return true;}
        if(!catalog){sendJson(res,{error:'项目策略池尚未连接'},503);return true;}
        sendJson(res,catalog.preflight(await readJsonBody(req)));return true;
      }
      if (req.method === 'GET' && pathname === '/strategy-backtest-api/spec') {
        sendJson(res, {
          contractVersion: CONTRACT_VERSION, completedStage: 1, canRunBacktest: false,
          canInspectStrategies:!!catalog,canCheckHistoryData:!!catalog,
          canCalculateMetrics: false, resultSource: 'strategy_execution_only',
          workMode: 'framework_first',
          frameworkPlan: FRAMEWORK_PLAN,
          defaultConfig: DEFAULT_BACKTEST_CONFIG, metrics: METRIC_DEFINITIONS,
          firstStrategy: FIRST_STRATEGY_SPEC,
          moduleInterfaces: MODULE_INTERFACES, phases: IMPLEMENTATION_PHASES,
        });
        return true;
      }
      if (req.method === 'POST' && pathname === '/strategy-backtest-api/validate-config') {
        const config = await readJsonBody(req);
        sendJson(res, { valid: true, ...prepareBacktestConfig(config), canRunBacktest: false });
        return true;
      }
      if (req.method === 'GET' && pathname === '/strategy-backtest-api/result-contract') {
        sendJson(res, createResultContract());
        return true;
      }
      sendJson(res, { error: '当前仅提供回测规范与参数校验。策略选择、区间执行和结果展示将与回测程序一起接通。' }, 404);
    } catch (error) {
      sendJson(res, { valid: false, error: error.message || '回测配置校验失败。' }, error.status || (error instanceof SyntaxError ? 400 : 500));
    }
    return true;
  };
}
