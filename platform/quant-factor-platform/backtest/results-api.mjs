import {buildResultsStrategyPool,compareResultsSelection} from './results-selection.mjs';

export function createResultsApi({database,sendJson,readJsonBody,getStrategies=()=>[]}){
  const prefix='/strategy-backtest-api/database';
  const overview=()=>{const result=database.overview();return {...result,strategyPool:buildResultsStrategyPool(getStrategies(),result.strategies)};};
  return async function handleResultsApi(req,res,pathname){
    if(pathname!==prefix&&!pathname.startsWith(prefix+'/'))return false;
    if(!database){sendJson(res,{error:'尚未连接回测结果数据库'},503);return true;}
    try{
      if(req.method==='POST'&&req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host){sendJson(res,{error:'只允许从本平台管理回测结果库'},403);return true;}
      const route=pathname.slice(prefix.length),url=new URL(req.url||pathname,'http://localhost');
      if(req.method==='GET'&&(route===''||route==='/')){sendJson(res,overview());return true;}
      if(req.method==='GET'&&route==='/runs'){sendJson(res,database.list(Object.fromEntries(url.searchParams)));return true;}
      if(req.method==='POST'&&route==='/sync'){sendJson(res,database.sync());return true;}
      if(req.method==='POST'&&route==='/save'){sendJson(res,database.saveCompleted(await readJsonBody(req)));return true;}
      if(req.method==='POST'&&route==='/compare'){sendJson(res,compareResultsSelection({database,pool:overview().strategyPool,input:await readJsonBody(req)}));return true;}
      const match=route.match(/^\/runs\/([^/]+)(?:\/(report))?$/);
      if(match&&req.method==='GET'){
        const id=decodeURIComponent(match[1]);sendJson(res,match[2]?database.report(id):database.detail(id));return true;
      }
      sendJson(res,{error:'回测结果库接口不存在'},404);
    }catch(error){sendJson(res,{error:error.message||'回测结果库读取失败'},error.status||(error instanceof SyntaxError||error instanceof URIError?400:500));}
    return true;
  };
}
