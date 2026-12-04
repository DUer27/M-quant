import {FIRST_STRATEGY_SPEC} from './spec.mjs';

export const ZERO_VOLUME_UNDEFINED=Object.freeze(['volume_price_confirmation','technical_composite','crowding_risk']);
const fail=message=>{throw Object.assign(Error(message),{code:'FACTOR_AVAILABILITY_INVALID',status:409});};
/** 原公式在长期停牌时量比为0/0；只承认有明确证明的这一种无定义边界。 */
export function validateFactorAvailability(row,{allowUndefined=false,sessionDate,requiredFactors=Object.keys(FIRST_STRATEGY_SPEC.factorWeights)}={}){
  const a=row.availability;
  if(a){
    if(!allowUndefined||a.reason!=='zero_volume_20_sessions'||a.sessions!==20||a.windowEnd!==sessionDate
      ||!/^\d{4}-\d{2}-\d{2}$/.test(a.windowStart||'')||a.windowStart>=a.windowEnd
      ||!Array.isArray(a.undefinedFactors)||a.undefinedFactors.length!==3
      ||new Set(a.undefinedFactors).size!==3||ZERO_VOLUME_UNDEFINED.some(k=>!a.undefinedFactors.includes(k)))fail('因子无定义原因或原公式边界证明无效');
  }
  for(const factor of requiredFactors){
    const value=row.values?.[factor];
    if(a&&ZERO_VOLUME_UNDEFINED.includes(factor)){
      if(value!==null)fail('原公式无定义因子必须显式保留null，禁止补值');
    }else if(typeof value!=='number'||!Number.isFinite(value))fail(`因子${factor}缺失或无效，禁止用中性值或零补齐`);
    else if(factor!=='kline_event_score'&&(value<0||value>1))fail(`因子${factor}未按原策略归一化到0—1`);
  }
  return Boolean(a);
}
