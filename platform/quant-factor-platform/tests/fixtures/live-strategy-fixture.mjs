import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {centerBatch} from '../paper-quote-fixtures.mjs';

// 全部为隔离测试构造的历史和报价，不作为实际采集或实盘证明。
export const LIVE_TEST_CODES=['000001','600036','601398'];
export const parseLiveTestCsv=text=>{const [head,...lines]=text.trim().split(/\r?\n/),keys=head.replace(/^\uFEFF/,'').split(',');return lines.map(line=>Object.fromEntries(line.split(',').map((value,i)=>[keys[i],value])));};
export function makeLiveTestHistory(root,{sessionDate='2026-12-02'}={}){
  const dates=[];let cursor=new Date(sessionDate+'T00:00:00Z');
  while(dates.length<251){if(![0,6].includes(cursor.getUTCDay()))dates.unshift(cursor.toISOString().slice(0,10));cursor.setUTCDate(cursor.getUTCDate()-1);}
  const directory=join(root,'outputs/live-market-data'),cache=join(directory,'cache');mkdirSync(cache,{recursive:true});
  writeFileSync(join(directory,'calendar.json'),JSON.stringify({dates:[...dates,'2026-12-03','2026-12-04','2026-12-07','2026-12-08'].filter((date,i,all)=>all.indexOf(date)===i).sort()}));
  const historyDates=dates.slice(0,-1),histories={};
  for(const [j,code]of LIVE_TEST_CODES.entries()){
    const rows=historyDates.map((date,i)=>{const close=12.16+.12*(Math.sin((i-249)/7+j)-Math.sin(j))+.0005*(i-249),volume=1000000*(1+j*.2)+i*11,open=close*.999;return {date,code,name:'离线测试股',open,close,high:close*1.002,low:open*.998,volume:volume/100,amount:volume*close,source:'sina.daily.qfq',adjust:'qfq'};});
    histories[code]=rows.map(row=>({date:row.date,open:row.open,high:row.high,low:row.low,close:row.close,volume:row.volume*100,amount:row.amount}));
    const keys=['date','code','name','open','close','high','low','volume','amount','source','adjust'];writeFileSync(join(cache,code+'.csv'),[keys.join(','),...rows.map(row=>keys.map(key=>row[key]).join(','))].join('\n'));
    writeFileSync(join(cache,code+'.json'),JSON.stringify({as_of:historyDates.at(-1),adjust:'qfq',source:'sina.daily.qfq'}));
  }
  return {histories,dates,sessionDate};
}
export function liveTestBatch(time,volume=100000){const batch=centerBatch(time,volume),base=batch.providers;batch.codes=[...LIVE_TEST_CODES];batch.providers=base.map(provider=>({...provider,data:LIVE_TEST_CODES.map(code=>({...structuredClone(provider.data[0]),code,turnover_pct:.8}))}));return batch;}
