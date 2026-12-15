import {join} from 'node:path';

// Only server-owned identifiers resolve to physical paths. The catalog never
// promotes a discovered file into a published input.
const roots={
  outputs:'outputs',
  market:'outputs/live-market-data',
  daily:'outputs/live-market-data/paper-market/daily-records.json',
  calendar:'outputs/live-market-data/calendar.json',
  screenSync:'outputs/live-market-data/paper-screen-sync',
  library:'platform/quant-factor-platform/config/stock-library.json',
  csi500:'outputs/sources/akshare/index_enhancement/processed/csi500_pool.csv',
  liquid50:'outputs/sources/akshare/symbols/core_liquid_50.csv',
  research:'outputs/research-market-data',
  paperInputs:'outputs/paper-backtest-inputs',
  core:'outputs/core-backtest',
  financial:'outputs/live-market-data/financial-reports',
  warehouse:'outputs/live-market-data/warehouse-index'
};
export function warehousePath(root,key,...parts){
  if(!Object.hasOwn(roots,key))throw Error('未登记的数据源');
  return join(root,roots[key],...parts);
}
export const warehouseReaders=Object.freeze({
  dailyIndex:'/market-data-api/daily-warehouse',
  market:'/paper/api/market',universe:'/paper/api/daily-universe',quotes:'/market-center/api/quotes',
  research:'/research-data-api/status',backtest:'/strategy-backtest-api/paper-inputs/status',
  finance:'/financial-api/published',
  fundamentals:'/financial-api/fundamentals',
  kline:'/position-stress-api/kline-search',
  factors:'/factor-api/factors',publication:'/market-data-api/status',strategy:'/paper/api/strategy-collection/status'
});
