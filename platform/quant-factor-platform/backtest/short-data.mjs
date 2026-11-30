import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';

export const VALIDATION_STRATEGY = Object.freeze({id:'validation_bank_momentum_10d_v1',version:'1.0.0',name:'固定三银行10日动量 · 短区间引擎验证',
  symbols:['sh.600000','sh.600036','sz.000001'],lookback:10,rebalanceDays:5,targetWeight:.9,
  boundary:'固定验证名单，具有事后选样偏差；独立验证策略，不代表项目原策略、指数增强或全A选股业绩。'});
export const FEE_RULES = Object.freeze({id:'cn-main-short-202611.v1',validFrom:'2026-11-02',validThrough:'2026-11-27',
  commissionRate:.00025,minimumCommission:5,stampDutySellRate:.0005,transferRate:.00001,slippageBps:5,
  assumptions:'佣金万分之2.5、最低5元和滑点5bp为沿用项目默认的模拟假设；佣金视为包含经手费及监管费，不重复收取。仅覆盖本验证窗口。',
  sources:[{label:'上交所：2023-08-28起证券交易印花税减半',url:'https://www.sse.com.cn/aboutus/mediacenter/hotandd/c/c_20230827_5725662.shtml'},
    {label:'cnht.com.cn 2026-04-29费用公示：卖出印花税0.5‰、双向过户费0.01‰',url:'https://www.cnht.com.cn/ueditor/jsp/upload/file/20260429/1777451680723035407.pdf'},
    {label:'上交所2026年交易规则（7月6日生效）：主板、T+1及交易单位',url:'https://www.sse.com.cn/lawandrules/sselawsrules2025/stocks/exchange/c/c_20260424_10816482.shtml'},
    {label:'深交所2026年交易规则',url:'https://docs.static.szse.cn/www/lawrules/rule/trade/W020260424690713155663.pdf'}]});
const fail=message=>{throw Object.assign(Error(message),{status:400});};
const validDate=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;
export function validateShortConfig(input={}){
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['start','end','initialCash'].includes(k)))fail('短区间任务仅接受start、end、initialCash；策略、名单、时序和规则不可覆盖');
  const config={strategyId:VALIDATION_STRATEGY.id,start:input.start??'2026-11-02',end:input.end??'2026-11-27',initialCash:input.initialCash??1_000_000};
  if(!validDate(config.start)||!validDate(config.end)||config.start<FEE_RULES.validFrom||config.end>FEE_RULES.validThrough||config.start>config.end)fail('首版已验证区间为2026-11-02至2026-11-27，请选择其中的交易日');
  if(typeof config.initialCash!=='number'||!Number.isFinite(config.initialCash)||config.initialCash<10000||config.initialCash>100_000_000||Math.abs(config.initialCash*100-Math.round(config.initialCash*100))>1e-5)fail('初始资金需为1万至1亿元、最多两位小数的数值');
  return config;
}
export function readShortSnapshot(projectRoot){
  const base=join(projectRoot,'outputs/short-backtest'),manifest=JSON.parse(readFileSync(join(base,'latest-snapshot.json'),'utf8'));
  if(!/^[a-f0-9]{64}$/.test(manifest.snapshotId))fail('行情快照ID无效');
  const payload=readFileSync(join(base,'snapshots',manifest.snapshotId,'data.json'));
  const hash=createHash('sha256').update(payload).digest('hex');
  if(hash!==manifest.snapshotId||hash!==manifest.sha256)fail('行情快照SHA-256不匹配，停止执行');
  return {snapshot:JSON.parse(payload),manifest};
}
export function validateShortData(snapshot,config){
  if(snapshot.schema!=='short-backtest-snapshot.v1'||snapshot.source!=='baostock')fail('不支持的样本来源');
  if(snapshot.universe?.kind!=='fixed_validation_basket')fail('此执行器仅支持独立固定验证名单');
  const symbols=Object.keys(snapshot.stocks||{}).sort();
  if(JSON.stringify(symbols)!==JSON.stringify(VALIDATION_STRATEGY.symbols))fail('验证名单与策略声明不符');
  const dates=snapshot.calendar;
  if(!Array.isArray(dates)||dates.some((d,i)=>!validDate(d)||i&&d<=dates[i-1]))fail('交易日历无效、重复或未排序');
  const first=dates.indexOf(config.start),last=dates.indexOf(config.end);
  if(first<VALIDATION_STRATEGY.lookback+1||last<first)fail('区间端点不在交易日历内，或至少11个交易日预热不足');
  const relevant=dates.slice(first-VALIDATION_STRATEGY.lookback-1,last+1),bars={};
  for(const symbol of symbols){
    const stock=snapshot.stocks[symbol],rows=stock.bars;
    if(!Array.isArray(rows)||new Set(rows.map(r=>r.date)).size!==rows.length)fail(symbol+'行情日期重复或缺失');
    const master=stock.basic?.find(r=>r.code===symbol);
    if(!master||master.type!=='1'||!master.ipoDate||master.ipoDate>relevant[0]||master.outDate&&master.outDate<=config.end)fail(symbol+'证券主表未覆盖验证区间');
    if(!Array.isArray(stock.adjustments)||stock.adjustments.length)fail(symbol+'窗口包含复权事件或缺少公司行动查询证据，首版暂停运行');
    if(!Array.isArray(stock.dividends))fail(symbol+'缺少分红查询证据');
    const actionFields=['dividOperateDate','dividPayDate','dividRegistDate','dividStockMarketDate'];
    if(stock.dividends.some(r=>actionFields.some(k=>r[k]>=relevant[0]&&r[k]<=config.end)))fail(symbol+'窗口包含公司行动；首版尚未接入分红送转账本');
    const byDate=new Map(rows.map(r=>[r.date,r]));let previous=null;
    bars[symbol]={};
    for(const day of relevant){
      const r=byDate.get(day);
      if(!r||r.code!==symbol||r.adjustflag!=='3'||!['0','1'].includes(r.tradestatus)||!['0','1'].includes(r.isST))fail(symbol+' '+day+'缺少明确交易状态或原价口径');
      if(r.isST!=='0')fail(symbol+' '+day+'包含ST状态，超出本次普通主板验证范围');
      const b={date:day,code:symbol,tradestatus:r.tradestatus,isST:r.isST};
      for(const key of ['open','high','low','close','preclose','volume','amount']){
        if(r[key]===undefined||r[key]===''||!Number.isFinite(Number(r[key])))fail(symbol+' '+day+'缺少有效'+key);
        b[key]=Number(r[key]);
      }
      if(Math.min(b.open,b.high,b.low,b.close,b.preclose)<=0||b.volume<0||b.amount<0||b.high<Math.max(b.open,b.close,b.low)||b.low>Math.min(b.open,b.close,b.high))fail(symbol+' '+day+'OHLCV异常');
      if(previous&&Math.abs(b.preclose-previous.close)>.011)fail(symbol+' '+day+'前收盘价不连续，需要公司行动或价格修订核验');
      if(r.tradestatus==='1'&&b.volume===0)fail(symbol+' '+day+'交易状态与成交量冲突');
      bars[symbol][day]=b;previous=b;
    }
  }
  const benchmark=new Map(snapshot.benchmark.map(r=>[r.date,r]));
  for(const day of dates.slice(first-1,last+1)){
    const r=benchmark.get(day);if(!r||r.code!=='sh.000300'||!(Number(r.close)>0))fail('基准在'+day+'缺失或代码不符');
  }
  return {dates:dates.slice(first,last+1),historyDates:relevant,baseDate:dates[first-1],bars,
    benchmark:Object.fromEntries([...benchmark].map(([d,r])=>[d,Number(r.close)])),
    audit:{status:'passed_for_fixed_validation_window',tradingDays:last-first+1,warmupDays:VALIDATION_STRATEGY.lookback+1,
      symbols,source:'baostock',corporateActions:'来源窗口内未返回事件，且前收盘价连续性复核通过；含公司行动区间暂不支持',
      limitations:['仅固定三股票名单，未验证历史指数成分或全A选股','日线开盘撮合为明确的模拟假设，不能还原真实排队成交','行情和状态为来源事后历史版本，未证明逐条原始发布时间']}};
}
