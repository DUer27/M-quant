import {createHash} from 'node:crypto';
export const PAPER_INPUT_SOURCE='mquant.paper-daily.audited-bridge.v1';
export const PAPER_INPUT_STRATEGIES=['core_volume_price_trend_v1','kline_assisted_confirmation'];
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
export const paperRowsHash=rows=>createHash('sha256').update(JSON.stringify(rows)).digest('hex');
export function validatePaperInputContract(snapshot){
  const fail=message=>{throw Object.assign(Error(message),{status:409,code:'PAPER_INPUT_INVALID'});};
  const binding=snapshot.paperInput;
  if(snapshot.source!==PAPER_INPUT_SOURCE||binding?.schema!=='paper-backtest-input.v1'||binding.metadataSource!=='baostock.audited_snapshot'||!hex(binding.metadataSnapshotId)||!hex(binding.publicationSha256)||!hex(binding.factorRebuild?.scriptSha256)||binding.factorRebuild.scriptSha256!==snapshot.formula?.sourceScriptSha256||binding.factorRebuild.formulaSha256!==snapshot.formula?.formulaSha256||binding.factorRebuild.recomputed!==true)fail('模拟盘回测输入缺少冻结身份或原公式重算证明');
  let paperRows=0,suspendedRows=0;
  for(const [code,stock]of Object.entries(snapshot.stocks||{})){
    const source=binding.stocks?.[code];if(!source||!hex(source.base)||source.overlay!==null&&!hex(source.overlay)||!hex(source.rowsSha256)||paperRowsHash(stock.bars)!==source.rowsSha256)fail(code+'模拟盘行情或审计状态绑定不一致');
    for(const bar of stock.bars){
      if(bar.marketSource==='paper_daily'){if(bar.tradestatus!=='1')fail(code+'交易状态与模拟盘行情来源不符');paperRows++;}
      else if(bar.marketSource==='audited_suspension'&&bar.tradestatus==='0'){suspendedRows++;}
      else fail(code+'存在未声明的行情替代来源');
    }
  }
  if(paperRows!==binding.counts?.paperRows||suspendedRows!==binding.counts?.suspensionRows||Object.keys(snapshot.stocks).length!==binding.counts?.stocks)fail('模拟盘输入实际行数与核验统计不一致');
  return binding;
}
