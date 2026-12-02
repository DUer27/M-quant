import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {prepareBacktestConfig} from './contracts.mjs';
import {DEFAULT_BACKTEST_CONFIG,FIRST_STRATEGY_SPEC} from './spec.mjs';
import {FEE_RULES} from './short-data.mjs';
import {boardRule} from './account-engine.mjs';
const fail=message=>{throw Object.assign(Error(message),{status:409,code:'CORE_DATA_BLOCKED'});};
export const CORE_WINDOW={start:'2026-11-02',end:'2026-11-13'};
export const CORE_DEFAULT_CONFIG={...structuredClone(DEFAULT_BACKTEST_CONFIG),period:{...CORE_WINDOW,endPolicy:'explicit'}};
export function prepareCoreConfig(input={}){
  const patch={...input,period:{...CORE_DEFAULT_CONFIG.period,...input.period}};
  if(patch.period.endPolicy==='previous_trading_day')fail('当前原策略只对已验收快照区间开放，请明确选择结束日期');
  const result=prepareBacktestConfig(patch),c=result.config;
  if(c.period.start<CORE_WINDOW.start||c.period.end>CORE_WINDOW.end)fail(`核心量价策略当前验收区间为${CORE_WINDOW.start}至${CORE_WINDOW.end}；11月全月试跑已识别实际持仓公司行动，须接入相应账本后另行放行`);
  if(c.universe.id!=='csi300'||c.benchmark.id!=='000300.XSHG')fail('本次只接通历史沪深300股票池及沪深300价格指数基准');
  if(c.universe.minListedTradingDays!==60)fail('本次快照按上市满60交易日筛选，不允许静默改变历史因子截面');
  if(c.account.initialCash<10000||c.account.initialCash>100000000)fail('当前验收资金范围为1万至1亿元');
  return result;
}
export function readCoreManifest(root){const m=JSON.parse(readFileSync(join(root,'outputs/core-backtest/latest-snapshot.json'),'utf8'));if(!/^[a-f0-9]{64}$/.test(m.snapshotId)||m.sha256!==m.snapshotId)fail('核心策略快照清单无效');return m;}
export function readCoreSnapshot(root){const manifest=readCoreManifest(root),payload=readFileSync(join(root,'outputs/core-backtest/snapshots',manifest.snapshotId,'data.json'));if(createHash('sha256').update(payload).digest('hex')!==manifest.sha256)fail('核心策略快照SHA-256不符');return {manifest,snapshot:JSON.parse(payload)};}
export function validateCoreData(snapshot,config){
  if(snapshot.schema!=='core-backtest-snapshot.v1'||snapshot.strategyId!==FIRST_STRATEGY_SPEC.id||snapshot.variant!==FIRST_STRATEGY_SPEC.variant||snapshot.source!=='baostock')fail('数据来源或核心策略重建口径不匹配');
  if(!/^[a-f0-9]{64}$/.test(snapshot.formula?.formulaSha256))fail('缺少项目原始因子表达式版本');
  if(Object.entries(FIRST_STRATEGY_SPEC.factorWeights).some(([key,value])=>snapshot.formula.factorWeights?.[key]!==value))fail('因子快照与当前核心策略方向权重不一致，需要重新准备');
  const dates=snapshot.calendar;
  if(!Array.isArray(dates)||dates.some((d,i)=>!/^\d{4}-\d{2}-\d{2}$/.test(d)||i&&d<=dates[i-1]))fail('核心策略交易日历无效');
  const first=dates.indexOf(config.period.start),last=dates.indexOf(config.period.end);
  if(first<126||last<first)fail('区间不在已验收交易日历内，或原公式预热不足');
  const sessions=dates.slice(first,last+1),baseDate=dates[first-1],symbols=Object.keys(snapshot.stocks).sort(),bars={},corporateEvents={},byDay={};
  for(const code of symbols){
    if(!/^\d{6}$/.test(code))fail('核心策略证券代码无效');boardRule(code);
    const stock=snapshot.stocks[code];
    if(!stock.ipoDate||!Array.isArray(stock.adjustments)||!Array.isArray(stock.bars)||new Set(stock.bars.map(r=>r.date)).size!==stock.bars.length)fail(code+'主表、公司行动或行情日期有误');
    const source=new Map(stock.bars.map(r=>[r.date,r]));bars[code]={};
    for(const day of [baseDate,...sessions]){
      const r=source.get(day);if(!r||r.code!==stock.security||r.adjustflag!=='3'||!['0','1'].includes(r.tradestatus)||!['0','1'].includes(r.isST))fail(`${code} ${day}缺少原价或明确交易状态`);
      const b={date:day,code,tradestatus:r.tradestatus,isST:r.isST};
      for(const key of ['open','high','low','close','preclose','volume','amount']){if(r[key]===''||r[key]===undefined||!Number.isFinite(Number(r[key])))fail(`${code} ${day}缺少${key}`);b[key]=Number(r[key]);}
      if(Math.min(b.open,b.high,b.low,b.close,b.preclose)<=0||b.volume<0||b.amount<0||b.high+1e-8<Math.max(b.open,b.low,b.close)||b.low-1e-8>Math.min(b.open,b.high,b.close))fail(`${code} ${day}OHLCV关系异常`);
      if(b.tradestatus==='1'&&b.volume===0)fail(`${code} ${day}交易状态与成交量冲突`);
      bars[code][day]=b;
    }
    for(const event of stock.adjustments){
      if(event.code!==stock.security||!Number.isFinite(Number(event.backAdjustFactor))||Number(event.backAdjustFactor)<=0)fail(code+'公司行动因子无效');
      if(sessions.includes(event.dividOperateDate))(corporateEvents[event.dividOperateDate]??=[]).push({code,reason:'来源除权因子事件，含分红/送转或拆并股，当前账本尚未验收该事件',evidence:event});
    }
  }
  for(const day of sessions){
    const history=snapshot.memberships[day],factors=snapshot.factors[day];
    if(!history||history.members.length!==300||new Set(history.members.map(r=>r.code)).size!==300||history.versionDates.some(d=>d>day)||history.members.some(r=>!r.updateDate||r.updateDate>day))fail(day+'历史沪深300成分缺失、重复或来自未来');
    const members=history.members.map(r=>r.code.split('.')[1]).sort();
    if(members.some(code=>!bars[code]||snapshot.stocks[code].outDate&&snapshot.stocks[code].outDate<=day))fail(day+'历史成员缺少有效证券主表');
    const eligible=members.filter(code=>bars[code][day].isST==='0'&&dates.filter(d=>snapshot.stocks[code].ipoDate<=d&&d<=day).length>=60);
    if(!factors||JSON.stringify([...factors.codes].sort())!==JSON.stringify(eligible)||factors.rows.length!==eligible.length||new Set(factors.rows.map(r=>r.code)).size!==eligible.length)fail(day+'因子截面不完整，禁止移除缺失股票或使用固定名单替代');
    for(const row of factors.rows){if(!eligible.includes(row.code))fail(day+'因子包含池外证券');for(const f of Object.keys(FIRST_STRATEGY_SPEC.factorWeights))if(typeof row.values?.[f]!=='number'||!Number.isFinite(row.values[f]))fail(day+' '+row.code+'因子'+f+'缺失');}
    byDay[day]={codes:eligible,sourceMembershipCount:300,versionDates:history.versionDates,excluded:factors.excluded};
  }
  if(!Array.isArray(snapshot.benchmark)||new Set(snapshot.benchmark.map(r=>r.date)).size!==snapshot.benchmark.length||snapshot.benchmark.some(r=>r.code!=='sh.000300'))fail('基准证券身份或日期重复校验失败');
  const benchmark=Object.fromEntries(snapshot.benchmark.map(r=>[r.date,Number(r.close)]));
  for(const day of [baseDate,...sessions])if(!(benchmark[day]>0))fail(day+'沪深300基准缺失');
  return {dates:sessions,historyDates:dates,baseDate,bars,benchmark,corporateEvents,universes:byDay,
    audit:{status:'passed_for_core_snapshot',strategyId:FIRST_STRATEGY_SPEC.id,variant:FIRST_STRATEGY_SPEC.variant,source:'baostock',
      universe:'csi300',membershipEvidence:'供应商逐日历史查询，300个唯一成员且版本日不晚于决策日；按当日ST和上市天数过滤',
      tradingDays:sessions.length,symbols:symbols.length,factorNames:Object.keys(FIRST_STRATEGY_SPEC.factorWeights),formula:snapshot.formula,
      corporateActions:'记录所有来源除权事件；账户实际持仓跨越未验收事件时阻断，不静默忽略或填零',
      limitations:[snapshot.availabilityModel,'历史OHLCV重建版；数据供应商替换为BaoStock，不冒充聚宽或Yiwan原始数据结果','日线开盘成交为显式模拟，不能复现真实队列']}};
}
export function coreFeeRules(c){return {...FEE_RULES,commissionRate:c.costs.commissionRate,minimumCommission:c.costs.minimumCommission,slippageBps:c.costs.slippageBps};}
