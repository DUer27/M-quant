import {defaultFractionalPolicy} from '../assets/fractional-shares.js';
import {createHash} from 'node:crypto';
import {prepareBacktestConfig} from './contracts.mjs';
import {CORE_DEFAULT_CONFIG} from './core-data.mjs';

export const PYTHON_CONTRACT='mquant.python-strategy.v1';
export const PYTHON_CAPABILITIES=['initialize','handle_data','get_history','get_current_data','get_universe','order','order_target','order_value','order_target_value','cancel_order','get_orders','get_trades','log'];
export const pythonError=(message,code='PYTHON_RUNTIME_ERROR',status=409)=>Object.assign(Error(message),{code,status});
export const isPythonStrategy=definition=>definition?.kind==='python_strategy';
export function pythonBundle(input){
  const bundle=input?.strategyDefinition||input?.definition||input;
  if(bundle?.kind!=='python_strategy'||bundle.contractVersion!==PYTHON_CONTRACT)throw pythonError('需要 mquant.python-strategy.v1 Python 策略包','PYTHON_CONTRACT_INVALID');
  for(const key of ['id','name','version'])if(typeof bundle[key]!=='string'||!bundle[key].trim())throw pythonError('Python 策略缺少 '+key,'PYTHON_CONTRACT_INVALID');
  if(!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(bundle.id))throw pythonError('Python 策略编号无效','PYTHON_CONTRACT_INVALID');
  const code=bundle.implementation?.code,fileName=bundle.implementation?.fileName||'strategy.py';
  if(bundle.implementation?.language!=='python'||typeof code!=='string'||!code.trim()||Buffer.byteLength(code)>1024*1024)throw pythonError('需要非空且不超过1MiB的 Python 源码','PYTHON_CONTRACT_INVALID');
  if(!/^[A-Za-z0-9_][A-Za-z0-9_.-]*[.]py$/.test(fileName))throw pythonError('策略文件名不得包含目录','PYTHON_CONTRACT_INVALID');
  if(bundle.requirements?.packages!==undefined&&(!Array.isArray(bundle.requirements.packages)||bundle.requirements.packages.some(row=>typeof row?.name!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(row.name)||typeof row.version!=='string'||!row.version.trim())))throw pythonError('Python 依赖声明无效','PYTHON_CONTRACT_INVALID');
  if(bundle.requirements?.python!==undefined&&(typeof bundle.requirements.python!=='string'||!bundle.requirements.python.trim()))throw pythonError('Python 版本声明无效','PYTHON_CONTRACT_INVALID');
  if(bundle.requirements?.capabilities!==undefined&&(!Array.isArray(bundle.requirements.capabilities)||bundle.requirements.capabilities.some(value=>typeof value!=='string'||!value.trim())))throw pythonError('Python 能力声明无效','PYTHON_CONTRACT_INVALID');
  return {...structuredClone(bundle),implementation:{...bundle.implementation,fileName},sourceSha256:createHash('sha256').update(code,'utf8').digest('hex')};
}
export function publishedPythonStrategy(definition){
  if(!isPythonStrategy(definition)||!definition.poolEntry||definition.poolEntry.id!==definition.id||definition.poolEntry.sourceProductId!==definition.source?.productId)throw pythonError('Python 回测只接受已确认入池的服务端策略','PYTHON_STRATEGY_NOT_PUBLISHED');
  const {poolEntry,...frozen}=definition;
  if(createHash('sha256').update(JSON.stringify(frozen)).digest('hex')!==poolEntry.definitionSha256)throw pythonError('Python 成品定义哈希不匹配','STRATEGY_SNAPSHOT_CHANGED');
  return pythonBundle(definition);
}
export function pythonDefaultConfig(definition){
  const bundle=pythonBundle(definition),config=structuredClone(CORE_DEFAULT_CONFIG);
  config.strategy={id:definition.id,version:bundle.version,variant:PYTHON_CONTRACT};
  config.portfolio={selectionCount:1,maxHoldings:6000,targetExposure:1,maxSingleWeight:1,rebalanceEveryTradingDays:1};
  return config;
}
export function preparePythonConfig(input,definition){
  const base=pythonDefaultConfig(definition),bundle=pythonBundle(definition);
  if(input?.strategy?.id&&input.strategy.id!==definition.id)throw pythonError('Python 策略身份不匹配','STRATEGY_ID_MISMATCH');
  if(input?.strategy&&Object.entries(input.strategy).some(([key,value])=>!Object.hasOwn(base.strategy,key)||value!==base.strategy[key]))throw pythonError('Python 策略版本与冻结身份不匹配','STRATEGY_ID_MISMATCH');
  const patch={...base,...input,strategy:base.strategy};
  for(const key of ['period','universe','benchmark','account','corporateActions','portfolio','execution','costs','statistics'])patch[key]={...base[key],...input?.[key]};
  if(input?.corporateActions?.fractionalSharePolicy===undefined)patch.corporateActions.fractionalSharePolicy=defaultFractionalPolicy(patch.period);
  const prepared=prepareBacktestConfig(patch,{strategySpec:base.strategy,allowCashRemainder:true});
  return {...prepared,sourceSha256:bundle.sourceSha256};
}
export function describePythonStrategy(definition){
  try{const b=pythonBundle(definition);return {configReady:true,localAdapterReady:true,family:'python_strategy',familyLabel:'Python 源码策略',stage:'python_runtime_required',label:'Python 源码已保存；运行时核对隔离环境、依赖和数据',statusLabel:'Python 源码执行入口',sourceSha256:b.sourceSha256,canRunBacktest:false,issues:[]};}
  catch(error){return {configReady:false,localAdapterReady:false,canRunBacktest:false,stage:'python_bundle_invalid',label:error.message,statusLabel:error.message,issues:[{field:'implementation',message:error.message}]};}
}
