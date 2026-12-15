import {publishedSymbol} from './assets/published-symbol.js';

// Display only. Report trades and their original price basis stay separate.
export function publishedKline(market, query) {
  const term=String(query??'').trim();
  const code=term.match(/(?<!\d)\d{6}(?!\d)/)?.[0];
  if(!term || term.length>80)throw Object.assign(Error('请输入股票代码或名称。'),{status:400});
  const {records}=market.dailyUniverse({query:code||term,limit:1});
  const stock=records[0];
  if(!stock || (code && code!==stock.code))throw Object.assign(Error('证券目录中没有找到该股票。'),{status:404});
  const feed=market.get('a-share-unified',{code:stock.code});
  const {item,receipt,current}=publishedSymbol(feed,stock.code);
  const security=item.code+(item.code.startsWith('6')?'.XSHG':/^[489]/.test(item.code)?'.XBSE':'.XSHE');
  const rows=item.day.map(({d,o,h,l,c,v,amount})=>({
    code:item.code,name:item.name,security,date:d,open:o,high:h,low:l,close:c,volume:v,amount,
    source:item.provenance.daily,adjust:'none'
  }));
  const lastDate=rows.at(-1).date;
  const publication={runId:receipt.runId,checkedThrough:receipt.checkedThrough,lastDate,current,
    adjust:'none',volumeUnit:'hands',amountUnit:'yuan'};
  const message='采集中心 · '+item.name+' '+item.code+' · 不复权 · 行情至 '+lastDate+
    ' · '+(current?'本轮':'历史')+'批次 '+receipt.runId.slice(0,12)+' · 仅供查看';
  return {item:{code:item.code,name:item.name,security,latestScore:null,rowCount:rows.length,
    rows,publication,publicationNote:message},message};
}
