import {readFileSync} from 'node:fs';
import {join} from 'node:path';

const read=path=>JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
const number=(n,label,positive=false)=>{if(typeof n!=='number'||!Number.isFinite(n)||(positive?n<=0:n<0))throw Error(label+'无效');return n;};
const time=(value,now)=>{const ms=typeof value==='string'?Date.parse(value):NaN;if(!Number.isFinite(ms)||ms>+now+5000)throw Error('行情时刻无效或在未来');return value;};
const ohlc=row=>{const [o,h,l,c]=['open','high','low','close'].map(k=>number(row[k],k,true));if(h<Math.max(o,l,c)||l>Math.min(o,h,c))throw Error('OHLC范围错误');return {o,h,l,c};};

export function readStrategyMinutes(envelope,code,now){
  const m=envelope?.data;
  if(m?.code!==code||!['sina.minute','eastmoney.minute'].includes(m.source)||m.adjust!=='none'||!Array.isArray(m.rows)||!m.rows.length||m.rows.length>60000||m.count!==m.rows.length)throw Error('分钟股票、来源、复权或条数不符');
  const received=time(envelope.received_at,now),source=time(m.source_time,now);let previous='';
  const rows=m.rows.map(row=>{
    const stamp=time(row.time,now),hhmm=stamp.slice(11,16);
    if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\+08:00$/.test(stamp)||stamp<=previous||stamp.slice(0,10)!==source.slice(0,10)||Date.parse(stamp)>Date.parse(received)+5000||!(hhmm>='09:30'&&hhmm<='11:30'||hhmm>='13:00'&&hhmm<='15:00'))throw Error('分钟时刻重复、乱序或不在连续交易时段');
    previous=stamp;return {t:stamp.slice(0,16).replace('T',' '),...ohlc(row),p:row.close,v:number(row.volume_shares,'分钟量')/100,amount:row.amount_yuan==null?null:number(row.amount_yuan,'分钟额'),closureVerified:false};
  });
  if(previous!==source)throw Error('分钟尾部时刻不符');
  return {rows,source:m.source,sourceTime:source,receivedAt:received};
}

export function createPaperStrategyMarket({projectRoot,market,demand,now=()=>new Date()}){
  const runtime=join(projectRoot,'outputs/live-market-data/intraday-trial');
  function get(){
    const binding=demand.status();if(!binding.ready)throw Object.assign(Error(binding.reason),{status:409});
    const stamp=now(),errors=[],unavailable=[],symbols=[];let daily;
    try{daily=market.get('a-share-unified',{codes:binding.codes});}catch(error){errors.push('日K：'+error.message);}
    for(const code of binding.codes){
      const historical=daily?.symbols.find(s=>s.code===code);let s=historical?structuredClone(historical):null;
      const componentErrors=[];
      let latest;
      for(const provider of ['sina','tencent'])try{
        const env=read(join(runtime,'quote-lane/quote-cache',provider+'-'+code+'.json')),q=env.data;
        if(q?.code!==code||q.source!==provider+'.quote'||q.adjust!=='none')throw Error('报价代码、来源或复权不符');
        const sourceTime=time(q.source_time,stamp),receivedAt=time(env.received_at,stamp);
        if(Date.parse(sourceTime)>Date.parse(receivedAt)+5000)throw Error('报价晚于接收时刻');
        const prices=ohlc({...q,close:q.last}),prevClose=number(q.previous_close,'昨收',true);
        const depth=Object.fromEntries(['asks','bids'].map(side=>[side,(q[side]||[]).filter(r=>r.price>0).slice(0,5).map(r=>[number(r.price,'盘口价',true),number(r.shares,'盘口量')/100])]));
        const candidate={code,name:q.name||code,tag:'策略股票池',type:'stock',prevClose,quote:{last:prices.c,open:prices.o,high:prices.h,low:prices.l,volume:number(q.volume_shares,'报价量')/100,amount:q.amount_yuan==null?null:number(q.amount_yuan,'报价额'),volRatio:null},day:[],min:[],depth,
          provenance:{quote:q.source,adjust:'none',sourceDate:sourceTime.slice(0,10),sourceTime,receivedAt,closureVerified:false,strategyEligible:false}};
        if(!latest||sourceTime>latest.provenance.sourceTime)latest=candidate;
      }catch(error){if(error.code!=='ENOENT')componentErrors.push(error.message);}
      // An old quote must not replace a newer, verified historical close.
      if(latest&&(!s||latest.provenance.sourceDate>=s.provenance.sourceDate)){
        s={...latest,...(s?{day:s.day,monthly:s.monthly}:{}),provenance:{...s?.provenance,...latest.provenance,daily:s?.provenance.daily||null}};
      }
      if(!s){unavailable.push({code,reason:'尚无可展示的已发布日K或有效报价'});continue;}
      try{
        const m=readStrategyMinutes(read(join(runtime,'minute-cache',code+'.json')),code,stamp);
        s.min=m.rows;s.provenance={...s.provenance,minute:m.source,minuteLastTime:m.rows.at(-1).t,minuteSourceTime:m.sourceTime,minuteReceivedAt:m.receivedAt,gapCount:0};
        for(let i=1;i<m.rows.length;i++){
          const a=m.rows[i-1].t.slice(-5),b=m.rows[i].t.slice(-5),minutes=t=>Number(t.slice(0,2))*60+Number(t.slice(3));
          if(minutes(b)-minutes(a)-(a<='11:30'&&b>='13:00'?90:0)>1)s.provenance.gapCount++;
        }
      }catch(error){componentErrors.push(error.code==='ENOENT'?'分钟缓存待采集':error.message);}
      s.tag='策略股票池';s.provenance.strategyEligible=false;s.provenance.componentErrors=componentErrors;symbols.push(s);
    }
    if(!symbols.length)throw Object.assign(Error('策略股票池尚无可展示缓存；开启按策略采集后等待取数，或在采集中心核对日K。'),{status:409});
    const coverage={total:binding.codes.length,quotes:symbols.filter(s=>s.provenance.sourceTime).length,minutes:symbols.filter(s=>s.min.length).length,daily:symbols.filter(s=>s.day.length).length,
      freshQuotes:symbols.filter(s=>s.provenance.sourceTime&&+stamp-Date.parse(s.provenance.sourceTime)>=0&&+stamp-Date.parse(s.provenance.sourceTime)<=15000).length,
      freshMinutes:symbols.filter(s=>s.provenance.minuteSourceTime&&+stamp-Date.parse(s.provenance.minuteSourceTime)>=0&&+stamp-Date.parse(s.provenance.minuteSourceTime)<=180000).length};
    return {meta:{schema:'mquant.paper-market.v1',mode:'strategy-collection',source:'采集中心 · 跟随策略股票池',builtAt:stamp.toISOString(),poolVersion:'strategy-'+binding.poolRevision,
      available:symbols.length,requested:binding.codes.length,coverage,unavailable,strategyCollection:binding,executionAllowed:false,
      warnings:[...errors,'日K与分钟按各自源时间展示；缺失数据不填充。分钟闭合未验证，仅供观察；原策略复权日K和交易准入不因本页供数改变。']},
      defaultSymbol:symbols[0].code,watchlist:symbols.map(s=>s.code),ticker:[],symbols};
  }
  return {get};
}
