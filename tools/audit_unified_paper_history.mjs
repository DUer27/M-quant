// Independent read-only validation of every written file and source hash.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {validateUnifiedHistory,aggregateUnifiedMonths} from '../platform/quant-factor-platform/paper-unified-history.mjs';
import {createPaperMarket} from '../platform/quant-factor-platform/paper-market.mjs';
import {terminal} from '../platform/quant-factor-platform/tests/paper-terminal-harness.mjs';
import {AFTER_HOURS_POLICY_VERSION} from '../platform/quant-factor-platform/after-hours-policy.mjs';

const root=resolve(fileURLToPath(new URL('..',import.meta.url))),directory=join(root,'outputs/live-market-data/unified-history');
const json=path=>JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
const digest=data=>createHash('sha256').update(data).digest('hex');
function csv(text){
  const lines=text.replace(/^\uFEFF/,'').trim().split(/\r?\n/),header=lines.shift().split(',');
  return lines.map(line=>{
    const fields=[];let value='',quoted=false;
    for(let i=0;i<line.length;i++){
      const c=line[i];
      if(c==='"'&&quoted&&line[i+1]==='"'){value+='"';i++;}
      else if(c==='"')quoted=!quoted;
      else if(c===','&&!quoted){fields.push(value);value='';}
      else value+=c;
    }
    fields.push(value);return Object.fromEntries(header.map((key,index)=>[key,fields[index]]));
  });
}
const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
const manifest=json(join(directory,'manifest.json')),errors=[],sources=new Map(),totals={stocks:0,bars:0,monthlyBars:0,afterHoursKnown:0,afterHours2026:0,bars2026:0,missingAmount:0,missingTurnover:0,extendedBars:0,sourceConflicts:0,latestStocks:0};
let preservedAnnualBars=0;
assert.equal(manifest.pass,true);assert.equal(manifest.stocks,manifest.requested);
for(const record of manifest.records){
  try{
    const bytes=readFileSync(join(directory,record.code+'.json'));assert.equal(digest(bytes),record.sha256,'written hash');
    const saved=JSON.parse(bytes),rows=validateUnifiedHistory(saved,record.code,today),months=aggregateUnifiedMonths(rows);
    assert.equal(rows.length,record.bars);assert.equal(saved.stats.primary_bars+(saved.stats.extended_bars||0)+(saved.stats.independent_added_bars||0),rows.length,'union count');
    assert.equal(saved.first_date,rows[0].d);assert.equal(saved.last_date,rows.at(-1).d);
    const keyed=new Map(saved.rows.map(row=>[row.d,row]));
    for(const prior of csv(readFileSync(join(root,'outputs/live-market-data/paper-universe/2026-daily-raw',record.code+'.csv'),'utf8'))){
      const merged=keyed.get(prior.date);assert.ok(merged,'annual date retained');
      for(const [key,column] of [['o','open'],['h','high'],['l','low'],['c','close']])assert.equal(merged[key],Number(prior[column]),'annual '+column);
      const multiplier=['share','shares'].includes(prior.volume_unit)?1:100;
      assert.equal(merged.volume_shares,Math.round(Number(prior.volume)*multiplier),'annual volume retained');
      if(prior.amount?.trim())assert.equal(merged.amount,Number(prior.amount),'known annual amount retained');
      if(prior.turnover_rate_pct?.trim())assert.equal(merged.turnoverRate,Number(prior.turnover_rate_pct),'known annual turnover retained');
      preservedAnnualBars++;
    }
    let shares=0;
    for(const month of months){
      const members=saved.rows.filter(r=>r.d.slice(0,7)===month.d.slice(0,7)),volume=members.reduce((n,r)=>n+r.volume_shares,0);
      assert.ok(Math.abs(month.v*100-volume)<1e-4,'monthly volume shares');shares+=volume;
      assert.equal(month.o,members[0].o);assert.equal(month.c,members.at(-1).c);
      assert.equal(month.h,Math.max(...members.map(r=>r.h)));assert.equal(month.l,Math.min(...members.map(r=>r.l)));
      for(const field of ['amount','turnoverRate']){
        const known=members.every(r=>r[field]!=null);
        if(!known)assert.equal(month[field]??null,null,'unknown month '+field);
        else assert.ok(Math.abs(month[field]-members.reduce((n,r)=>n+r[field],0))<.01,'monthly '+field);
      }
      const eligible=rows.filter(r=>r.d.slice(0,7)===month.d.slice(0,7)&&r.afterHoursStatus!=='not_applicable');
      if(!eligible.length||eligible.some(r=>r.afterHoursStatus==='pending'))assert.equal(month.afterHoursAmount,null,'inapplicable/incomplete month');
      else assert.ok(Math.abs(month.afterHoursAmount-eligible.reduce((n,r)=>n+r.afterHoursAmount,0))<.01,'applicable after-hours sum');
    }
    assert.equal(shares,saved.rows.reduce((n,r)=>n+r.volume_shares,0),'monthly partition');
    for(const [path,hash] of Object.entries(saved.input_sha256)){if(sources.has(path))assert.equal(sources.get(path),hash);sources.set(path,hash);}
    totals.stocks++;totals.bars+=rows.length;totals.monthlyBars+=months.length;
    totals.afterHoursKnown+=rows.filter(r=>r.afterHoursAmount!=null).length;totals.afterHours2026+=rows.filter(r=>r.d.startsWith('2026-')&&r.afterHoursAmount!=null).length;
    totals.bars2026+=rows.filter(r=>r.d.startsWith('2026-')).length;
    totals.missingAmount+=rows.filter(r=>r.amount==null).length;totals.missingTurnover+=rows.filter(r=>r.turnoverRate==null).length;
    totals.extendedBars+=saved.stats.extended_bars||0;totals.sourceConflicts+=saved.conflicts.length;totals.latestStocks+=rows.at(-1).d===manifest.as_of;
  }catch(error){errors.push({code:record.code,error:error.message});}
  if((totals.stocks+errors.length)%500===0)console.log(JSON.stringify({audited:totals.stocks,errors:errors.length}));
}
for(const [path,expected] of sources){try{assert.equal(digest(readFileSync(join(root,path))),expected);}catch(error){errors.push({path,error:'Source changed or missing: '+error.message});}}
const protectedFiles=json(join(directory,'protected-accounts.json'));
for(const [path,expected] of Object.entries(protectedFiles)){try{assert.equal(digest(readFileSync(join(root,path))),expected);}catch(error){errors.push({path,error:'Account/config changed: '+error.message});}}

const market=createPaperMarket({projectRoot:root,parseCsv:()=>{throw Error('Unified feed must use its validated dataset');}}),samples=[];
for(const code of ['000001','600519','300750','688981','688012','688256','688111','688008','300059','300015','300124','300014','920025']){
  try{
    const feed=market.get('a-share-unified',{code}),s=feed.symbols[0],t=terminal();assert.equal(t.load(feed),true);t.flush();
    for(const timeframe of ['日','周','月','季','年']){
      t.run(`setTimeframe('${timeframe}');draw();showTip({clientX:300,clientY:100},state.data.bars.length-1,100)`);
      assert.doesNotMatch(t.nodes.get('tip').innerHTML,/NaN|undefined/);t.balanced();
    }
    samples.push({code,first:s.day[0].d,last:s.day.at(-1).d,bars:s.day.length,months:s.monthly.length,afterHours:s.provenance.historyAfterHoursCoverage});
  }catch(error){errors.push({code,error:'Actual adapter/UI scripts: '+error.message});}
}
const report={schema:'mquant.unified-history-audit.v1',pass:!errors.length,at:new Date().toISOString(),afterHoursPolicyVersion:AFTER_HOURS_POLICY_VERSION,totals,
  sourceFilesVerified:sources.size,preservedAnnualBars,protectedAccountConfigFiles:Object.keys(protectedFiles).length,renderedSampleViews:samples.length*5,samples,errors};
writeFileSync(join(directory,'selfcheck.json'),JSON.stringify(report,null,2));
console.log(JSON.stringify(report));process.exitCode=report.pass?0:1;
