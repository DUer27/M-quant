// Local, read-only integration check using actual saved data and the terminal's UI harness.
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join,resolve} from 'node:path';
import {createPaperMarket} from '../platform/quant-factor-platform/paper-market.mjs';
import {terminal} from '../platform/quant-factor-platform/tests/paper-terminal-harness.mjs';

const projectRoot=resolve(fileURLToPath(new URL('..',import.meta.url)));
const parseCsv=text=>{
  const lines=text.trim().split(/\r?\n/),header=lines.shift().split(',');
  return lines.map(line=>{
    const fields=[];let field='',quoted=false;
    for(let i=0;i<line.length;i++){
      const char=line[i];
      if(char==='"'&&quoted&&line[i+1]==='"'){field+='"';i++;}
      else if(char==='"')quoted=!quoted;
      else if(char===','&&!quoted){fields.push(field);field='';}
      else field+=char;
    }
    fields.push(field);return Object.fromEntries(header.map((key,index)=>[key,fields[index]]));
  });
};
const market=createPaperMarket({projectRoot,parseCsv});
const codes=['688981','688012','688256','688111','688008','300750','300059','300015','300124','300014','000001','600519','920025'];
const records=[];
for(const code of codes){
  const feed=market.get('a-share-2026',{code}),stock=feed.symbols[0],t=terminal();
  assert.equal(t.load(feed),true,code+' UI must accept actual saved feed');t.flush();
  for(const timeframe of ['日','月','周']){
    t.run(`setTimeframe('${timeframe}');draw();showTip({clientX:300,clientY:100},state.data.bars.length-1,100)`);
    const html=t.nodes.get('tip').innerHTML;
    assert.doesNotMatch(html,/NaN|undefined/);
    assert.match(html,/盘后量/);assert.match(html,/盘后额/);
    if(stock.provenance.afterHoursCoverage?.known)assert.match(t.nodes.get('feedStatus').textContent,/2026盘后/);
  }
  if(code==='920025')assert.match(t.nodes.get('tip').innerHTML,/盘后量.*未提供/);
  if(code==='688981'){
    const bar=stock.day.find(row=>row.d==='2026-12-03');
    assert.equal(bar.afterHoursVolume,286.39);assert.equal(bar.afterHoursAmount,3723070);
    assert.ok(stock.monthly.every(row=>row.afterHoursAmount!=null));
  }
  if(code==='000001'){
    assert.equal(stock.day.find(row=>row.d==='2026-01-05')?.afterHoursAmount,undefined);
    assert.equal(stock.monthly[0].afterHoursAmount,null);
  }
  t.balanced();
  records.push({code,dayBars:stock.day.length,afterHours:stock.provenance.afterHoursCoverage,
    lastDate:stock.day.at(-1).d,lastAmount:stock.day.at(-1).afterHoursAmount??null,
    renderedTimeframes:['日','月','周']});
}
const report={schema:'mquant.after-hours-ui-selfcheck.v1',pass:true,checkedAt:new Date().toISOString(),
  method:'Real saved adapter output through actual terminal scripts/Canvas harness; authenticated browser not exercised',records};
const path=join(projectRoot,'outputs/live-market-data/after-hours/2026/ui-selfcheck.json');
mkdirSync(join(path,'..'),{recursive:true});writeFileSync(path,JSON.stringify(report,null,2));
console.log(JSON.stringify(report));
