// 新浪研究版按交易日历滞后一个交易日。缺口在观察日上判断，不能挪到前后一天。
import {poolBlocked} from './pool-adapter.mjs';
import {poolStrategy} from './pool-strategies.mjs';
import {timestamp} from './adapters/data-access.mjs';

// 当前版本只允许已核验的 2024-07-16 全日缺口。600027 后续停牌，故其五日窗口延至 8 月。
const gaps=Object.freeze({
  '2024-07-16':300,'2024-07-17':300,'2024-07-18':300,'2024-07-19':299,
  '2024-07-22':299,'2024-08-02':1,'2024-08-05':1,
});
const skip='sina_incomplete_five_day_window';
const demand=(ok,message)=>{if(!ok)throw poolBlocked(message,'SINA_RESEARCH_FLOW_REQUIRED');};

export function sinaSchedule(snapshot,dates,interval){
  const proof=snapshot.inputEvidence?.sinaResearchFlow;
  demand(interval===5,'新浪研究版每 5 个交易日观察一次');
  const spec=poolStrategy(snapshot.strategyId);
  demand(spec?.sinaResearch&&proof?.originalId===spec.parentId&&proof.joinQuantEquivalenceVerified===false&&
    proof.denominator==='r0+r1+r2+r3'&&!snapshot.inputEvidence.historicalCapitalFlow,
    '新浪分档必须保留研究分母、对应原策略和未验证等价性说明');
  demand(proof?.provider==='Sina.MoneyFlow.ssl_qsfx_lscjfb'&&proof.researchOnly===true&&
    proof.lagTradingDays===1&&proof.publicationTimeVerified===false&&proof.gapDate==='2024-07-16',
    '新浪研究版必须标明数据来源和未经发布时间验证的次交易日可见假设');
  demand(Object.keys(proof.gapWindows||{}).length===Object.keys(gaps).length&&
    Object.entries(gaps).every(([date,n])=>proof.gapWindows[date]===n),'新浪五日窗口缺口清单与研究版本不一致');
  const observations=[],skipped=[],byDecision=new Map();
  for(let i=0;i<dates.length;i+=interval){
    const observationDate=dates[i],decisionDate=dates[i+1]??null,executionDate=dates[i+2]??null;
    const schedule={observationDate,decisionDate,executionDate,missingCount:gaps[observationDate]??0};
    if(!executionDate){
      skipped.push({...schedule,reason:decisionDate?'no_next_execution_session':'no_next_decision_session'});
      continue;
    }
    observations.push(schedule);
    if(schedule.missingCount)skipped.push({...schedule,reason:skip});
    else byDecision.set(decisionDate,observationDate);
  }
  return {observations,byDecision,audit:{observationCount:Math.ceil(dates.length/interval),decisionCount:byDecision.size,
    researchOnly:true,lagTradingDays:1,publicationTimeVerified:false,skipped}};
}

export function validateSinaObservation({snapshot,factor,schedule,bars,spec}){
  const {observationDate:day,decisionDate,missingCount}=schedule;
  const cut=decisionDate+'T18:30:00+08:00',stamp=day+'T15:00:00+08:00';
  demand(factor.observationDate===day&&factor.decisionDate===decisionDate&&factor.asOf===cut,
    day+' 新浪研究版观察日或次交易日决策时点不符');
  demand(snapshot.sourceScriptSha256===factor.sourceVersion&&
    snapshot.sourceFiles.some(row=>row.file===spec.source&&row.sha256===factor.sourceVersion),
    day+' 新浪研究版原公式来源指纹不符');
  demand(timestamp(factor.membershipAvailableAt)<=timestamp(day+'T18:30:00+08:00')&&
    factor.members.every(c=>Object.hasOwn(bars,c)&&bars[c][day]),day+' 新浪研究版历史成分必须在观察日可见且有原价行情');
  demand(Array.isArray(factor.rows)&&Array.isArray(factor.excluded),day+' 新浪研究版缺少明确的入选或排除清单');
  if(missingCount){
    demand(factor.skipReason===skip&&factor.missingCount===missingCount&&factor.rows.length===0&&
      factor.excluded.length===300&&factor.excluded.every(row=>row.reason===skip),
      day+' 新浪五日资金窗口有缺口，必须整次跳过并保留全部成员原因');
    return;
  }
  demand(!factor.skipReason&&(factor.missingCount??0)===0&&factor.rows.length>=spec.minCrossSection,
    day+' 新浪研究版缺少足够因子或擅自跳过无缺口的观察日');
  for(const row of factor.rows){
    const bar=bars[row.code]?.[day];
    demand(row.dataAsOf===stamp&&row.availableAt===cut,day+' 新浪资金截面需在下一交易日 18:30 可用');
    demand(bar?.tradestatus==='1'&&bar.listedSessions>=60&&bar.amount>0&&bar.close===row.values?.close&&bar.amount===row.values?.money,
      day+' 新浪因子报价必须匹配观察日原价、成交额和交易状态');
  }
  for(const row of factor.excluded){
    const bar=bars[row.code]?.[day];
    demand(bar?.tradestatus==='0'||bar?.isST==='1'||bar?.listedSessions<60,day+' 新浪研究版无缺口时不得删掉可交易成分');
  }
}
