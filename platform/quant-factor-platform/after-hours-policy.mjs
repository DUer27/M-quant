// Rules are historical applicability, independent of missing source values.
export const AFTER_HOURS_POLICY_VERSION='2026-12-05.v1';
export function afterHoursApplicability(code,date) {
  if(/^(688|689)\d{3}$/.test(code))return date>='2019-07-22'?'applicable':'not_applicable';
  if(/^30\d{4}$/.test(code))return date>='2020-08-24'?'applicable':'not_applicable';
  if(/^(00|60)\d{4}$/.test(code))return date>='2026-07-06'?'applicable':'not_applicable';
  // BSE's 2026 rule defers implementation to a separate notice. Do not infer
  // a start date from the rule publication or from another exchange's launch.
  if(/^(920\d{3}|43\d{4}|8[37]\d{4})$/.test(code))return date<'2026-07-06'?'not_applicable':'unverified';
  return 'unverified';
}

export function classifyAfterHours(code,bar) {
  const {afterHoursReason,...clean}=bar;
  const applicability=afterHoursApplicability(code,bar.d);
  if(applicability==='not_applicable')return {...clean,afterHoursStatus:'not_applicable',afterHoursVolume:null,afterHoursAmount:null};
  if(bar.afterHoursVolume!=null&&bar.afterHoursAmount!=null)return {...clean,afterHoursStatus:bar.afterHoursVolume===0&&bar.afterHoursAmount===0?'zero':'reported'};
  return {...clean,afterHoursStatus:'pending',afterHoursReason:applicability==='unverified'?'实施范围待核实':'来源缺失'};
}

export function summarizeAfterHours(rows) {
  const counts={reported:0,zero:0,notApplicable:0,pending:0,unverified:0,total:rows.length};
  for(const row of rows){
    const status=row.afterHoursStatus;
    if(status==='not_applicable')counts.notApplicable++;
    else if(status==='zero')counts.zero++;
    else if(status==='reported')counts.reported++;
    else {counts.pending++;if(row.afterHoursReason==='实施范围待核实')counts.unverified++;}
  }
  return {...counts,known:counts.reported+counts.zero,applicable:counts.total-counts.notApplicable-counts.unverified};
}

export function aggregateAfterHours(rows) {
  const counts=summarizeAfterHours(rows);
  if(counts.notApplicable===counts.total)return {afterHoursStatus:'not_applicable',afterHoursReason:null,afterHoursVolume:null,afterHoursAmount:null,afterHoursCounts:counts};
  if(counts.pending)return {afterHoursStatus:'pending',afterHoursReason:counts.unverified===counts.pending?'实施范围待核实':'来源缺失',afterHoursVolume:null,afterHoursAmount:null,afterHoursCounts:counts};
  const eligible=rows.filter(r=>r.afterHoursStatus!=='not_applicable');
  return {afterHoursStatus:counts.reported?'reported':'zero',afterHoursReason:null,afterHoursVolume:eligible.reduce((n,r)=>n+Math.round(r.afterHoursVolume*100),0)/100,
    afterHoursAmount:eligible.reduce((n,r)=>n+r.afterHoursAmount,0),afterHoursCounts:counts};
}
