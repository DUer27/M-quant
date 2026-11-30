const fail=(message,code='INVALID_ADAPTER_DATA')=>Object.assign(Error(message),{code,status:409});
export function timestamp(value,label='时间'){
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)||!Number.isFinite(Date.parse(value)))throw fail(`${label}必须为带时区的ISO时间`);
  const day=value.slice(0,10);if(new Date(day+'T00:00:00Z').toISOString().slice(0,10)!==day)throw fail(`${label}日期无效`);
  return Date.parse(value);
}
export function visibleAt(value,asOf,label='数据'){
  if(timestamp(value,label+'可见时间')>timestamp(asOf,'决策时间'))throw fail(`${label}晚于当前决策时间，禁止读取未来数据`,'FUTURE_DATA');
}
export function codesOf(codes){
  if(!Array.isArray(codes)||!codes.length||codes.some(code=>typeof code!=='string'||!/^\d{6}$/.test(code))||new Set(codes).size!==codes.length)throw fail('证券代码必须为不重复的六位字符串');
  return [...codes];
}
export const DATA_ACCESS_CONTRACT=Object.freeze({
  version:'1.0.0',market:{method:'getFactorsAsOf',status:'provider_required',requiredMetadata:['dataSnapshotId','asOf','sessionDate','universeId','variant','sourceVersion'],requiredRowMetadata:['code','dataAsOf','availableAt','values']},
  financials:{method:'getFinancialsAsOf',status:'reserved_not_fetched',requiredQuery:['codes','fields','asOf'],requiredRowMetadata:['code','reportPeriod','publishedAt','availableAt','values'],missingProvider:'CAPABILITY_UNAVAILABLE',visibility:'publishedAt <= availableAt <= asOf',defaultValues:false},
});
export function createStrategyDataAccess({market,financials}={}){
  return {
    capabilities:Object.freeze({marketFactors:typeof market?.getFactorsAsOf==='function',financials:typeof financials?.getFinancialsAsOf==='function'}),
    async getFactorsAsOf(query){
      timestamp(query?.asOf);codesOf(query?.codes);
      if(typeof market?.getFactorsAsOf!=='function')throw fail('尚未接入历史量价因子快照提供者','CAPABILITY_UNAVAILABLE');
      return structuredClone(await market.getFactorsAsOf(structuredClone(query)));
    },
    async getFinancialsAsOf(query){
      const requestedCodes=codesOf(query?.codes);const asOf=timestamp(query?.asOf,'财报决策时间');
      if(!Array.isArray(query.fields)||!query.fields.length||query.fields.some(field=>typeof field!=='string'||!/^[A-Za-z][A-Za-z0-9_.]*$/.test(field)))throw fail('财报接口必须明确声明所需字段');
      if(typeof financials?.getFinancialsAsOf!=='function')throw fail('财报数据接口已预留，首版未接入财报提供者','CAPABILITY_UNAVAILABLE');
      const result=await financials.getFinancialsAsOf(structuredClone(query));
      if(!result||!Array.isArray(result.rows)||typeof result.sourceVersion!=='string'||!result.sourceVersion)throw fail('财报提供者缺少记录或来源版本');
      const rows=[];
      for(const row of result.rows){
        if(!requestedCodes.includes(row.code)||typeof row.reportPeriod!=='string'||!row.reportPeriod)throw fail('财报记录代码或报告期无效');
        const published=timestamp(row.publishedAt,'财报公告时间'),available=timestamp(row.availableAt,'财报版本可见时间');
        if(available<published)throw fail('财报版本可见时间不能早于公告时间');
        if(published>asOf||available>asOf)continue;
        const values={};for(const field of query.fields){const value=row.values?.[field];if(typeof value!=='number'||!Number.isFinite(value))throw fail(`财报字段${field}缺失或无效，禁止补零`);values[field]=value;}
        rows.push({code:row.code,reportPeriod:row.reportPeriod,publishedAt:row.publishedAt,availableAt:row.availableAt,values});
      }
      return {sourceVersion:result.sourceVersion,asOf:query.asOf,rows};
    },
  };
}
