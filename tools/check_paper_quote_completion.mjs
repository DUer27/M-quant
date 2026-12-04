// HTTP and UI read-back for saved quotes, daily history and supplemental minutes.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {terminal} from '../platform/quant-factor-platform/tests/paper-terminal-harness.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)),base='http://127.0.0.1:5555';
if(!process.env.MQUANT_ACCESS_KEY)throw Error('请通过MQUANT_ACCESS_KEY传入当前本地服务访问密钥');
const login=await fetch(base+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:process.env.MQUANT_ACCESS_KEY})});
assert.equal(login.status,200);const logged=await login.json(),cookie=login.headers.get('set-cookie')?.split(';')[0];assert.ok(cookie);
try{
  const get=async path=>{const response=await fetch(base+path,{headers:{cookie}});assert.equal(response.status,200,path);return response.json();};
  const data=await get('/paper/api/market?source=sina'),raw=await get('/paper/api/market?source=sina-daily'),tdx=await get('/paper/api/market?source=tdx-history');
  const progress=JSON.parse(readFileSync(join(root,'outputs/live-market-data/qa/paper-quote-gaps-20261203/progress.json'),'utf8'));
  const original=JSON.parse(readFileSync(join(root,'platform/quant-factor-platform/config/stock-library.json'),'utf8'));
  assert.equal(progress.state,'completed');assert.equal(progress.stocks.length,50);assert.equal(raw.meta.available,100);assert.equal(raw.meta.requested,100);assert.equal(tdx.meta.available,50);assert.deepEqual(data.meta.coverage,{quotes:100,minutes:100,daily:100,total:100});
  const t=terminal();assert.equal(t.load(data),true);t.flush();const ledger=t.run('JSON.stringify(acc)'),rows=[];
  const referenceLabels=[];for(let minute=0;minute<1440;minute++){const label=String(Math.floor(minute/60)).padStart(2,'0')+':'+String(minute%60).padStart(2,'0');if(label>='09:31'&&label<='11:30'||label>='13:01'&&label<='14:57'||label==='15:00')referenceLabels.push(label);}
  for(const target of progress.stocks){
    const s=data.symbols.find(s=>s.code===target.code),h=raw.symbols.find(s=>s.code===target.code);assert.ok(s&&h);assert.equal(h.day.length,250);assert.equal(h.day.at(-1).d,'2026-12-02');assert.ok(h.day.every(b=>b.amount!=null&&b.turnoverRate!=null));assert.ok(s.min.length>0&&s.min.length<=242);assert.equal(s.min.length,progress.minute.find(row=>row.code===target.code).count);assert.ok(s.min.every(m=>m.t.startsWith('2026-12-03 ')));assert.match(s.min.at(-1).t,/15:00$/);assert.equal(s.provenance.daily,'sina.daily.raw');assert.equal(s.provenance.dailyAdjust,'none');
    t.context.code=target.code;t.run('setSymbol(code)');for(const tf of ['分时','1分','日','周','月','季','年']){t.context.tf=tf;t.run('setTimeframe(tf);draw()');assert.ok(t.run('state.data'));}t.balanced();
    const labels=new Set(s.min.map(m=>m.t.slice(-5)));rows.push({code:target.code,name:target.name,daily:h.day.length,asOf:h.day.at(-1).d,minute:s.min.length,lastMinute:s.min.at(-1).t,missingSourceLabels:referenceLabels.filter(label=>!labels.has(label))});
  }
  assert.equal(t.run('JSON.stringify(acc)'),ledger);assert.equal(t.stored.size,0);assert.equal(original.stocks.filter(s=>s.minute).length,50);assert.equal(original.stocks.filter(s=>s.daily).length,50);
  const report={ok:true,at:new Date().toISOString(),completedStocks:rows.length,newDailyBars:rows.reduce((n,s)=>n+s.daily,0),newMinutePoints:rows.reduce((n,s)=>n+s.minute,0),coverage:data.meta.coverage,independentHistoryCoverage:{ready:raw.meta.available,total:raw.meta.requested},remainingSourceGaps:rows.filter(r=>r.missingSourceLabels.length).map(({code,name,missingSourceLabels})=>({code,name,missingSourceLabels})),originalTdxStocks:tdx.meta.available,scheduledMinutePoolUnchanged:50,coreDailyPoolUnchanged:50,allChartPeriodsPassed:true,accountWrites:0,rows};
  writeFileSync(join(root,'outputs/live-market-data/qa/paper-quote-gaps-20261203/selfcheck.json'),JSON.stringify(report,null,2)+'\n');const {rows:details,...summary}=report;console.log(JSON.stringify(summary,null,2));
}finally{if(logged.reused===false)await fetch(base+'/auth/logout',{method:'POST',headers:{cookie}});}
