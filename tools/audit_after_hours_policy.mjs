// Read-only coverage audit; writes only its report and actionable gap list.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {join,resolve} from 'node:path';
import {classifyAfterHours,afterHoursApplicability,AFTER_HOURS_POLICY_VERSION} from '../platform/quant-factor-platform/after-hours-policy.mjs';
const root=resolve(fileURLToPath(new URL('..',import.meta.url))),runtime=join(root,'outputs/live-market-data'),out=join(runtime,'after-hours-gap-repair');
const json=p=>JSON.parse(readFileSync(p,'utf8').replace(/^\uFEFF/,''));
const manifest=json(join(runtime,'unified-history/manifest.json')),years={},pending=[],errors=[];
const totals={stocks:0,bars:0,reported:0,zero:0,notApplicable:0,pending:0,unverified:0};
const count=(object,key)=>object[key]=(object[key]||0)+1;
for(const record of manifest.records){
  try{
    const data=readFileSync(join(runtime,'unified-history',record.code+'.json'));
    assert.equal(createHash('sha256').update(data).digest('hex'),record.sha256);
    const saved=JSON.parse(data);assert.equal(saved.rows.length,record.bars);totals.stocks++;
    for(const row of saved.rows){
      const c=classifyAfterHours(record.code,{d:row.d,afterHoursVolume:row.after_hours_volume_shares==null?null:row.after_hours_volume_shares/100,afterHoursAmount:row.afterHoursAmount});
      const year=row.d.slice(0,4),y=years[year]??={bars:0,reported:0,zero:0,notApplicable:0,pending:0,unverified:0,pendingByDate:{}};
      const key=c.afterHoursStatus==='not_applicable'?'notApplicable':c.afterHoursStatus;
      totals.bars++;y.bars++;count(totals,key);count(y,key);
      if(c.afterHoursStatus==='pending'){
        count(y.pendingByDate,row.d);
        const applicability=afterHoursApplicability(record.code,row.d);
        if(applicability==='unverified'){y.unverified++;totals.unverified++;}
        pending.push([record.code,row.d,applicability,c.afterHoursReason]);
      }
    }
  }catch(error){errors.push({code:record.code,error:error.message});}
}
// Protect every non-null field present immediately before this alias repair.
const before=JSON.parse(gunzipSync(readFileSync(join(out,'before-unified-history-302132.json.gz'))));
const after=json(join(runtime,'unified-history/302132.json'));
assert.equal(before.rows.length,after.rows.length);let filled=0;
for(let i=0;i<before.rows.length;i++){
  const old=before.rows[i],row=after.rows[i];
  for(const [key,value] of Object.entries(old)){
    if(key==='fieldSources'){for(const [k,v] of Object.entries(value))assert.deepEqual(row.fieldSources[k],v);}
    else if(value!=null)assert.deepEqual(row[key],value,'known value '+old.d+' '+key);
  }
  assert.equal(row.d,old.d);
  if(old.afterHoursAmount==null&&row.afterHoursAmount!=null)filled++;
}
assert.equal(filled,761);
const protectedAccounts=json(join(runtime,'unified-history/protected-accounts.json'));
for(const [path,hash] of Object.entries(protectedAccounts))assert.equal(createHash('sha256').update(readFileSync(join(root,path))).digest('hex'),hash,'account/config');
for(const y of Object.values(years)){y.known=y.reported+y.zero;y.applicable=y.bars-y.notApplicable-y.unverified;assert.equal(y.known+y.pending-y.unverified,y.applicable);}
const report={schema:'mquant.after-hours-policy-audit.v1',pass:!errors.length,at:new Date().toISOString(),policyVersion:AFTER_HOURS_POLICY_VERSION,totals,byYear:years,aliasFilledPairs:filled,protectedAccountFiles:Object.keys(protectedAccounts).length,errors};
writeFileSync(join(out,'coverage-selfcheck.json'),JSON.stringify(report,null,2));
writeFileSync(join(out,'pending.csv'),'code,date,applicability,reason\n'+pending.map(r=>r.join(',')).join('\n')+'\n');
console.log(JSON.stringify(report));process.exitCode=report.pass?0:1;
