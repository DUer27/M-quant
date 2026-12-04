import definition from './ohlcv-strategies.json' with {type:'json'};

// 保留研究脚本的六组公式及默认Top10；明确使用当前可核验的沪深300历史截面。
export const OHLCV_STRATEGIES=Object.freeze(definition.strategies.map(strategy=>Object.freeze({
  ...strategy,mode:'ohlcv_rank',variant:definition.variant,universe:'csi300',benchmarkId:'000300.XSHG',
  topN:10,bufferN:10,feeModel:'short_202611',source:definition.source,
  boundary:'原日线组合公式的沪深300历史成分回测；数据源为BaoStock，非原AkShare样本业绩。默认每5个交易日等权Top10；收盘信号、次日开盘模拟成交。组合得分保留12位小数，同分按证券代码排序。',
})));
