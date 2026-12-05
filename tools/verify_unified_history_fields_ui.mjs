// Exercise the real adapter and terminal scripts on actual 2023/2024 bars.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createPaperMarket} from '../platform/quant-factor-platform/paper-market.mjs';
import {terminal} from '../platform/quant-factor-platform/tests/paper-terminal-harness.mjs';

const root=resolve(fileURLToPath(new URL('..',import.meta.url)));
const market=createPaperMarket({projectRoot:root,parseCsv:()=>{throw Error('Unified feed must not parse legacy CSV');}}),records=[];
for(const code of ['000001','600519','300750','688981','688089','688143','300059','002717','920017','920025']){
  const feed=market.get('a-share-unified',{code}),stock=feed.symbols[0],t=terminal();
  assert.equal(t.load(feed),true,code+' feed accepted');t.flush();
  const result={code,views:[]};
  for(const year of ['2023','2024']){
    const index=stock.day.findIndex(r=>r.d.startsWith(year+'-'));
    if(index<0)continue;
    t.run(`setTimeframe('日');showTip({clientX:300,clientY:100},${index},100)`);
    let html=t.nodes.get('tip').innerHTML;
    assert.doesNotMatch(html,/NaN|undefined/);
    if(stock.day[index].referenceClose!=null)assert.doesNotMatch(html,/缺前收/);
    assert.match(html,/涨跌/);assert.match(html,/振幅/);assert.match(html,/成交量/);
    if(stock.day[index].amount!=null)assert.doesNotMatch(html,/成交额<\/span><b>未提供/);
    result.views.push({year,timeframe:'日',date:stock.day[index].d,changePct:stock.day[index].changePct,amplitude:stock.day[index].amplitudePct,amount:stock.day[index].amount,turnover:stock.day[index].turnoverRate});
    for(const timeframe of ['周','月','季','年']){
      t.context.targetYear=year;
      t.run(`setTimeframe('${timeframe}');`);
      const actual=t.run('state.data.bars.map(b=>({date:dayKey(b.date),v:b.v,amount:b.amount,turnoverRate:b.turnoverRate,changePct:b.changePct,amplitudePct:b.amplitudePct}))');
      const at=actual.findIndex(b=>b.date.startsWith(year+'-'));
      if(at<0)continue;
      t.run(`showTip({clientX:300,clientY:100},${at},100)`);
      html=t.nodes.get('tip').innerHTML;
      assert.doesNotMatch(html,/NaN|undefined/);assert.match(html,/累计换手率/);
      if(actual[at].changePct!=null)assert.doesNotMatch(html,/缺前收/);
      if(actual[at].turnoverRate!=null)assert.doesNotMatch(html,/累计换手率<\/span><b>未提供/);
      result.views.push({year,timeframe,...actual[at]});
    }
  }
  t.balanced();records.push(result);
}
const report={schema:'mquant.history-fields-ui.v1',pass:true,at:new Date().toISOString(),views:records.reduce((n,r)=>n+r.views.length,0),records};
writeFileSync(join(root,'outputs/live-market-data/history-field-completion/ui-selfcheck.json'),JSON.stringify(report,null,2));
console.log(JSON.stringify(report));
