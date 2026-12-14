// Canonical security metadata. Collection support and execution eligibility stay separate.
export const quoteCodeSupported=code=>typeof code==='string'&&/^(?:(?:00|30|60)\d{4}|(?:688|689|920)\d{3})$/.test(code);
export const simulationCodeSupported=code=>typeof code==='string'&&/^(00|30|60)\d{4}$/.test(code);
export function normalizeSecurity(input,{source='manual-unverified',asOf=new Date().toISOString()}={}) {
  if(!input||typeof input!=='object')throw Error('证券记录无效');
  const code=String(input.code||'').trim(),name=String(input.name||'').trim();let exchange=String(input.exchange||'').toUpperCase();
  if(!/^\d{6}$/.test(code)||!name||name.length>40||/[\x00-\x1f]/.test(name))throw Error('证券代码或名称无效');
  if(!exchange)exchange=/^6/.test(code)?'SH':/^(00|30)/.test(code)?'SZ':/^920/.test(code)?'BJ':'';
  if(!['SH','SZ','BJ'].includes(exchange)||exchange==='SH'&&!/^6\d{5}$/.test(code)||exchange==='SZ'&&!/^(00|30)\d{4}$/.test(code)||exchange==='BJ'&&!/^(?:920\d{3}|43\d{4}|8[37]\d{4})$/.test(code))throw Error('代码与交易所不匹配；旧北交所代码需要明确交易所');
  const board=exchange==='BJ'?'beijing':exchange==='SH'&&/^68/.test(code)?'star':exchange==='SZ'&&/^30/.test(code)?'chinext':'main';
  const date=value=>{if(value===undefined||value===null||value==='')return null;if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||!Number.isFinite(Date.parse(value))||new Date(value).toISOString().slice(0,10)!==value)throw Error('上市/退市日期无效');return value;};
  const listingDate=date(input.listingDate),delistingDate=date(input.delistingDate),listingStatus=input.listingStatus||'unknown';
  if(!['listed','delisted','unknown'].includes(listingStatus)||listingDate&&delistingDate&&delistingDate<listingDate)throw Error('上市状态或日期关系无效');
  const riskName=/ST|退|^[NC*]/i.test(name),currentQuoteSupported=quoteCodeSupported(code);
  return {id:code+'.'+exchange,code,exchange,name,board,instrumentType:/^689/.test(code)?'cdr':'common-stock',listingDate,delistingDate,listingStatus,
    metadataSource:String(source).slice(0,100),metadataAsOf:asOf,nameRisk:riskName,
    quoteAdapterSupported:currentQuoteSupported,simulationSupport:simulationCodeSupported(code)&&!riskName&&listingStatus!=='delisted'?'snapshot-model-only':'adapter-or-rule-pending',
    note:'名称风险标记不等于正式证券状态；主表收录不代表已取得行情或允许模拟成交。'};
}
