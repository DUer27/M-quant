import {fileURLToPath} from 'node:url';
const sourceRoot=fileURLToPath(new URL('../../../',import.meta.url));

// 本次异常随临时任务返回，不写策略定义、准入状态或历史结果库。
export function runtimeError(error,{projectRoot,strategyId,code='EXECUTION_FAILED'}={}){
  const name=error?.name||'Error',message=error?.message||String(error),errorCode=error?.code||code;
  let traceback=error?.stack||`${name}: ${message}`;
  for(const candidate of new Set([projectRoot,sourceRoot].filter(Boolean))){
    const root=candidate.replaceAll('\\','/').replace(/\/$/,'');
    traceback=traceback.replaceAll('\\','/');
    for(const prefix of [root+'/',encodeURI(root)+'/'])traceback=traceback.replaceAll('file:///'+prefix,'').replaceAll('file://'+prefix,'').replaceAll(prefix,'');
  }
  return {name,code:errorCode,message,traceback,...(strategyId?{strategyId}:{})};
}
