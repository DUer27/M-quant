import {createHash} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
export const NL=String.fromCharCode(10);
export const pythonPeriod={start:'2026-11-02',end:'2026-11-06',endPolicy:'explicit'};
export const pythonInput={period:pythonPeriod,universe:{id:'all_a',minListedTradingDays:0},account:{initialCash:100000}};
// 完全合成输入，仅验证执行层，不能当作真实市场回测结果。
export function pythonSnapshot(){
  const calendar=['2026-10-29','2026-10-30','2026-11-02','2026-11-03','2026-11-04','2026-11-05','2026-11-06'];
  const stocks=Object.fromEntries(['600000','000001'].map((code,j)=>{const security=(j?'sz.':'sh.')+code;return [code,{security,name:'合成证券'+j,exchange:j?'sz':'sh',ipoDate:'2020-01-01',outDate:null,adjustments:[],dividends:[],bars:calendar.map((date,i)=>({date,code:security,open:10+j*10+i*.1,close:10+j*10+i*.1,high:11+j*10+i*.1,low:9+j*10+i*.1,preclose:10+j*10+Math.max(0,i-1)*.1,volume:10000000,amount:100000000,adjustflag:'3',tradestatus:'1',isST:'0'}))}];}));
  return {schema:'python-daily-snapshot.v1',source:'synthetic_execution_test_only',availabilityModel:'合成日线收盘可见，仅供测试',period:pythonPeriod,calendar,stocks,universe:{id:'all_a',membership:'point_in_time',membershipEvidence:'synthetic_test_only',includesHistoricalDelisted:true,minListedTradingDays:0},memberships:Object.fromEntries(calendar.map(date=>[date,{versionDates:['2026-10-29'],members:Object.values(stocks).map(stock=>({code:stock.security,updateDate:'2026-10-29'}))}])),benchmark:calendar.map((date,i)=>({date,close:100+i}))};
}
export function writePythonSnapshot(root,snapshot=pythonSnapshot()){
  const text=JSON.stringify(snapshot),snapshotId=createHash('sha256').update(text).digest('hex'),folder=join(root,'outputs/core-backtest/snapshots',snapshotId);mkdirSync(folder,{recursive:true});writeFileSync(join(folder,'data.json'),text);writeFileSync(join(root,'outputs/core-backtest/latest-snapshot.json'),JSON.stringify({snapshotId,sha256:snapshotId,period:pythonPeriod}));return snapshotId;
}
export function pythonProduct(code,id='unregistered_python_id'){return {contractVersion:'mquant.python-strategy.v1',kind:'python_strategy',id,name:'合成Python策略 '+id,version:'1',implementation:{language:'python',fileName:'chosen_strategy.py',code}};}
export const unequalCode=[
  'from mquant_api import get_universe, get_history, order_target_value, log',
  'def initialize(context):',
  '    context.state["count"] = 0',
  '    log.info("真实Python初始化")',
  'def handle_data(context, data):',
  '    names = sorted(get_universe(context.run_config.universe.id))',
  '    history = get_history(names, ["close"], 2)',
  '    assert len(history) == 4',
  '    assert context.current_dt.tzinfo is not None',
  '    context.state["count"] += 1',
  '    if context.state["count"] == 1:',
  '        order_target_value(names[0], 60000)',
  '        order_target_value(names[1], 20000)',
  '    print("已执行", context.state["count"])',
].join(NL);
