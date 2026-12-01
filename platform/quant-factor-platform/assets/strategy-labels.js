// 仅精简选择区的展示名称，策略ID、真实报告名称及基准口径保持可追溯。
export function strategySelectionName(name){
  const original=String(name||'未命名策略');
  return original.replace(/沪深\s*300|中证\s*(?:2000|1000|500)|上证\s*(?:180|50|指数)|科创\s*50|创业板(?:指数|指)/g,'')
    .replace(/[（(]\s*[)）]/g,'').replace(/^[\s·／/—\-:：]+|[\s·／/—\-:：]+$/g,'').replace(/\s{2,}/g,' ').trim()||original;
}

export function benchmarkLabel(id){
  const code=String(id||'');
  return ({'000300.XSHG':'沪深300','000300.SH':'沪深300','000905.XSHG':'中证500','000905.SH':'中证500',
    '000852.XSHG':'中证1000','000852.SH':'中证1000','000001.XSHG':'上证指数','000001.SH':'上证指数'})[code]||code||'未声明';
}

export function universeLabel(id){
  return ({csi300:'沪深300',csi500:'中证500',all_a:'全A',fixed_validation_pool:'固定验证名单'})[id]||String(id||'未声明');
}
