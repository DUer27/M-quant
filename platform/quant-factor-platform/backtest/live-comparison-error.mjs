/** 仅序列化本次实际抛出的异常；不读取、预置或持久化策略失败原因。 */
export function comparisonRuntimeError(error, fallbackCode='LIVE_EXECUTION_FAILED'){
  const name=typeof error?.name==='string'?error.name:'Error';
  const code=typeof error?.code==='string'?error.code:fallbackCode;
  const message=typeof error?.message==='string'?error.message:String(error??'Unknown error');
  const stack=typeof error?.stack==='string'?error.stack:`${name}: ${message}`;
  return {name,code,message,stack};
}
