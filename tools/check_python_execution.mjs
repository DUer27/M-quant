import {randomUUID} from 'node:crypto';
import {pythonBundle} from '../platform/quant-factor-platform/backtest/python-contract.mjs';
import {createPythonSession} from '../platform/quant-factor-platform/backtest/python-runtime/session.mjs';
// 只检查正式隔离环境、SDK加载与顺序回调；不生成回测绩效，不拉取镜像。
const runId=randomUUID(),session=createPythonSession({runId,timeoutMs:15000,onRpc:()=>{throw Error('健康检查不应访问数据或账户');}});
try{
  const bundle=pythonBundle({contractVersion:'mquant.python-strategy.v1',kind:'python_strategy',id:'runtime_health_check',name:'Python执行环境检查',version:'1',implementation:{language:'python',code:'def initialize(context): pass'+String.fromCharCode(10)+'def handle_data(context, data): pass'}});
  const environment=await session.call('load',{runId,bundle});
  await session.call('initialize',{context:{phase:'initialize'}});await session.call('bar',{context:{phase:'after_close'},data:{}});await session.close();
  console.log(JSON.stringify({status:'ready',scope:'python_runtime_only',mode:session.mode,limits:session.limits,environment},null,2));
}catch(error){console.error(JSON.stringify({status:'unavailable',code:error.code||'PYTHON_RUNTIME_ERROR',message:error.message},null,2));process.exitCode=1;}
finally{try{await session.stop();}catch(error){console.error(JSON.stringify({status:'stop_failed',code:error.code,message:error.message}));process.exitCode=1;}}
