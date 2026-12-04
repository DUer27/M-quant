import {FEE_RULES} from './short-data.mjs';

export const HISTORICAL_RULE_VERSION='cn-a-2023-2025.v1';
export function feesOnDate(day,overrides={}){
  if(day<'2023-01-01'||day>'2025-12-31')throw Error(day+'不在已声明的2023—2025历史费用规则范围内');
  return {...FEE_RULES,...overrides,id:HISTORICAL_RULE_VERSION,
    stampDutySellRate:day<'2023-08-28'?.001:.0005,transferRate:.00001,
    validFrom:'2023-01-01',validThrough:'2025-12-31',
    assumptions:'佣金与滑点为用户假设；卖出印花税2023-08-28起减半；过户费双向0.001%。',
    sources:[{label:'财政部、税务总局2023年第39号公告，2023-08-28起减半征收证券交易印花税',url:'https://www.mof.gov.cn/'},
      {label:'中国结算2022-04-29起股票交易过户费下调',url:'https://www.chinaclear.cn/'}]};
}

export function historicalExecutionRule(symbol,day,bar,stock){
  const code=symbol.split('.').at(-1);
  if(!['0','1'].includes(bar.isST))throw Error(`${day} ${symbol}缺少明确历史ST状态`);
  const isBse=stock.exchange==='bj';
  const ruleVisible=typeof bar.ruleAvailableAt==='string'&&Number.isFinite(Date.parse(bar.ruleAvailableAt))
    &&Date.parse(bar.ruleAvailableAt)<=Date.parse(day+'T09:30:00+08:00');
  const rule=isBse?{id:'BSE',minimum:100,step:1,limit:.3,maxOrder:1000000}
    :/^68[89]\d{3}$/.test(code)?{id:'STAR',minimum:200,step:1,limit:.2,maxOrder:100000}
    :/^30\d{4}$/.test(code)?{id:'CHINEXT',minimum:100,step:100,limit:.2,maxOrder:300000}
    :/^(?:00|60)\d{4}$/.test(code)?{id:'MAIN',minimum:100,step:100,limit:bar.isST==='1'?.05:.1,maxOrder:1000000}
    :null;
  if(!rule)throw Error('未知历史交易板块：'+symbol);
  if(bar.limitStatus==='unlimited'&&bar.ruleEvidence&&ruleVisible)return {...rule,unlimited:true};
  // 年度执行必须提供当日明确价格限制，避免普通规则误用到新股或重新上市日。
  if(!(bar.limitUp>0)||!(bar.limitDown>0)||bar.limitDown>bar.limitUp||!bar.ruleEvidence||!ruleVisible)
    throw Error(`${day} ${symbol}缺少当日涨跌停价格、特殊阶段或规则证据`);
  return {...rule,limitUp:bar.limitUp,limitDown:bar.limitDown};
}
