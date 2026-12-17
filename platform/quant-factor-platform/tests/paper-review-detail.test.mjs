import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {readPaperSignalDays,recordPaperSignalDay} from '../paper-signal-days.mjs';
import {buildPaperReview} from '../paper-review.mjs';
import {paperHash} from '../paper-execution.mjs';
import {paperDeskRoot} from '../paper-desk.mjs';
import {createPaperAutomation} from '../paper-automation.mjs';

function temp(t){const root=mkdtempSync(join(tmpdir(),'mquant-paper-review-detail-'));t.after(()=>rmSync(root,{recursive:true,force:true}));return root;}
const fee=(commission,transfer,stamp)=>({commission,transfer,stamp,total:commission+transfer+stamp});

test('daily signal record merges selected pool, candidate and source-time quote without losing existing evidence',t=>{
  const root=temp(t),accountId=randomUUID();
  recordPaperSignalDay(root,'strategy',accountId,{day:'2026-12-09',at:'2026-12-09T15:00:00+08:00',signalId:'sig-1',
    pool:[{code:'600000',name:'浦发银行',rank:1,weight:.2,reason:'项目策略排名',values:{trend:1.2}}],
    quotes:[{code:'600000',name:'浦发银行',last:10.25,sourceTime:'2026-12-09T14:59:59+08:00',quoteSource:'sina.quote',quoteMode:'dual',crossCheckProvider:'tencent'}]});
  recordPaperSignalDay(root,'strategy',accountId,{day:'2026-12-09',at:'2026-12-09T15:00:00+08:00',signalId:'sig-1',
    candidates:[{id:'candidate-1',code:'600000',side:'buy',price:10.25,qty:100,targetQuantity:200,reason:'策略候选',sizing:{budget:2000}}]});
  const result=readPaperSignalDays(root,'strategy',accountId);
  assert.equal(result.length,1);
  assert.equal(result[0].rows[0].selection.rank,1);
  assert.equal(result[0].rows[0].selection.values.trend,1.2);
  assert.equal(result[0].rows[0].decision.id,'candidate-1');
  assert.equal(result[0].rows[0].quote.last,10.25);
  assert.equal(result[0].rows[0].quote.quoteMode,'dual');
});

test('selected case shows close-date evidence, next-open budget estimate, and ledger P&L by actual fills',t=>{
  const projectRoot=temp(t),accountId=randomUUID(),buyOrderId=randomUUID(),sellOrderId=randomUUID(),buyTradeId=randomUUID();
  recordPaperSignalDay(projectRoot,'strategy',accountId,{day:'2026-12-09',at:'2026-12-09T15:00:00+08:00',signalId:'sig-1',
    pool:[{code:'600000',name:'浦发银行',rank:1,weight:.2,reason:'项目策略排名',values:{trend:1.2}}],
    quotes:[{code:'600000',name:'浦发银行',last:10.1,sourceTime:'2026-12-09T14:59:59+08:00',quoteSource:'sina.quote',crossCheckProvider:'tencent'}],
    candidates:[{id:'candidate-1',code:'600000',name:'浦发银行',side:'buy',price:10.1,qty:100,targetQuantity:200,reserve:1015,
      reason:'当时策略买入候选',sizing:{equity:10000,availableCash:5000,budget:1200,budgetPct:12,targetQuantity:200}}]});
  const account={available:true,id:accountId,source:'external',sourceBinding:'sina',day:'2026-12-11',integrity:{ok:true},
    orders:[{id:buyOrderId,intentId:'candidate-1',code:'600000',name:'浦发银行',side:'buy',qty:100,filled:100,cap:10.2,status:'已成交',day:'2026-12-10',submittedAt:'2026-12-10T09:31:00+08:00'},
      {id:sellOrderId,intentId:'sell-1',code:'600000',name:'浦发银行',side:'sell',qty:100,filled:100,cap:10.9,status:'已成交',day:'2026-12-11',submittedAt:'2026-12-11T09:31:00+08:00'}],
    trades:[{id:buyTradeId,orderId:buyOrderId,code:'600000',side:'buy',qty:100,price:10.2,amount:1020,fees:fee(5,.01,0),date:'2026-12-10',sourceTime:'2026-12-10T09:32:00+08:00',source:'sina',quoteSource:'tencent',quoteMode:'dual',crossCheckProvider:'eastmoney'},
      {id:randomUUID(),orderId:sellOrderId,code:'600000',side:'sell',qty:100,price:11,amount:1100,fees:fee(5,.01,.55),date:'2026-12-11',sourceTime:'2026-12-11T10:02:00+08:00',source:'sina',quoteMode:'dual',crossCheckProvider:'tencent'}],
    quotes:[{code:'600000',name:'浦发银行',last:11.1,sourceTime:'2026-12-11T15:00:00+08:00',quoteSource:'sina.quote'}]};
  const dailyProvider=code=>({code,name:'浦发银行',provenance:{daily:'local.raw.daily',historySources:['sina.history.raw']},day:[
    {d:'2026-12-09',o:10,h:10.3,l:9.9,c:10.1,v:500},
    {d:'2026-12-10',o:10.2,h:10.6,l:10.1,c:10.4,v:700},
    {d:'2026-12-11',o:10.9,h:11.2,l:10.8,c:11.1,v:800}]});
  const result=buildPaperReview({projectRoot,mode:'strategy',account,query:{mode:'strategy',account_id:accountId,case_id:buyTradeId},dailyProvider});
  assert.equal(result.detail.status,'closed');
  assert.equal(result.detail.entry.items.find(row=>row.label==='收盘数据日期').value,'2026-12-09');
  assert.equal(result.detail.riskExceeded,false);
  assert.equal(result.detail.riskCheckAvailable,true);
  assert.equal(result.detail.netPnl,69.43);
  assert.equal(result.detail.daily.rows.length,3);
  assert.equal(result.detail.daily.rows.at(-1).quote.source,'新浪＋腾讯');
  assert.equal(result.detail.daily.rows[1].signals.find(s=>s.status==='filled').reason,'腾讯＋东方财富');
  assert.equal(result.detail.daily.rows[0].quote.source,'新浪');
  assert.equal(result.detail.holding.records[0].source,'腾讯＋东方财富');
  assert.equal(result.detail.assumptions.items.find(row=>row.label==='账本成交报价来源').value,'腾讯＋东方财富 / 新浪＋腾讯');
  assert.equal(result.detail.daily.rows.at(-1).signals[0].kind,'selected');
  assert.equal(result.detail.daily.rows[0].signals.some(signal=>signal.kind==='sell'),true);
  assert.equal(result.detail.sizing.items.find(row=>row.label==='次日开盘测算数量').value,'100 股');
  assert.equal(result.detail.sizing.items.find(row=>row.label==='测算含费金额').value,'1025.01 元');
  assert.equal(result.detail.pnl.items.find(row=>row.label==='净盈亏').value,'69.43 元');
  assert.equal(result.detail.assumptions.items.find(row=>row.label==='有交叉报价证据的成交').value,'2 / 2');
});

function ledger(t){
  const projectRoot=temp(t),id=randomUUID(),code='600000';
  const account={available:true,id,source:'external',sourceBinding:'sina',day:'2026-12-16',integrity:{ok:true},
    orders:[],trades:[],quotes:[{code,name:'浦发银行',last:18,sourceTime:'2026-12-16T15:00:00+08:00',quoteSource:'sina'}]};
  const fill=(date,side,qty,price,fees=fee(5,0,0),order=null)=>{
    if(!order){
      order={id:randomUUID(),intentId:randomUUID(),code,side,qty,filled:qty,status:'已成交',day:date,submittedAt:date+'T09:30:00+08:00'};
      account.orders.push(order);
    }
    const trade={id:randomUUID(),orderId:order.id,code,side,qty,price,amount:price*qty,fees,date,
      sequence:account.trades.length+1,sourceTime:date+'T09:31:00+08:00',source:'sina'};
    account.trades.push(trade);
    return {order,trade};
  };
  const review=(params={},bars=[])=>buildPaperReview({projectRoot,mode:'strategy',account,
    query:{account_id:id,...params},dailyProvider:()=>({code,provenance:{adjust:'none'},day:bars})});
  const record=({day,...rest})=>recordPaperSignalDay(projectRoot,'strategy',id,{day,at:day+'T14:55:00+08:00',...rest});
  return {account,code,fill,review,record,projectRoot};
}

test('open case stays aligned with the per-sale ledger basis after reducing and adding shares',t=>{
  const {account,fill,review}=ledger(t);
  const {trade}=fill('2026-12-09','buy',200,10,fee(5,.02,0));
  fill('2026-12-10','sell',100,12,fee(5,.01,.60));
  fill('2026-12-11','buy',100,20,fee(5,.02,0));
  const {detail}=review({case_id:trade.id});
  assert.equal(detail.remainingQty,200);
  assert.equal(detail.remainingCost,3007.53);
  assert.equal(detail.realizedPnl,191.88);
  assert.equal(detail.unrealizedPnl,592.47);
  assert.equal(detail.totalPnl,784.35);
  assert.equal(detail.netPnl,null);
  assert.equal(detail.holding.records[2].price,20);
  assert.equal(detail.pnl.items.find(row=>row.label==='按当前报价合计盈亏').value,'784.35 元');
  account.quotes=[];
  const noQuote=review({case_id:trade.id}).detail;
  assert.equal(noQuote.realizedPnl,191.88);
  assert.equal(noQuote.unrealizedPnl,null);
  assert.equal(noQuote.totalPnl,null);
});

test('stock view sorts ledger events and computes both averages before applying inclusive date filters',t=>{
  const {account,code,fill,review}=ledger(t);
  const first=fill('2026-12-09','buy',200,10).trade;
  fill('2026-12-10','sell',100,12);
  fill('2026-12-11','sell',100,12);
  const second=fill('2026-12-14','buy',100,14).trade;
  account.trades.reverse();
  const bars=Array.from({length:60},(_,i)=>({d:new Date(Date.parse('2026-12-10')-(59-i)*86400000).toISOString().slice(0,10),c:i+1,v:10}));
  const {daily,cases}=review({code,start:'2026-12-10',end:'2026-12-10'},bars);
  assert.deepEqual(cases.map(row=>row.id),[second.id,first.id]);
  assert.deepEqual(daily.range,{start:'2026-12-10',end:'2026-12-10'});
  assert.equal(daily.rows.length,1);
  assert.equal(daily.rows[0].ma20,50.5);
  assert.equal(daily.rows[0].ma60,30.5);
  assert.equal(daily.rows[0].volume,10);
  assert.equal(daily.rows[0].signals.find(s=>s.kind==='held').qty,100);
  assert.equal(daily.rows[0].signals.find(s=>s.status==='filled').label,'卖出成交');
  assert.throws(()=>review({code,start:'2026-02-29'}),/参数无效/);
  assert.throws(()=>review({code,start:'2026-12-11',end:'2026-12-10'}),/参数无效/);
  assert.throws(()=>review({case_id:first.id,code:'600030'}),/该股票没有/);
});

test('separate close and execution days join by signal ID, preserve checks, and never roll a missing open forward',t=>{
  const {code,fill,review,record}=ledger(t);
  const {trade,order}=fill('2026-12-10','buy',100,10);
  const checks=[{label:'趋势分数 ≥ 0.45',value:'0.56',status:'passed'}];
  record({day:'2026-12-09',signalId:'close-a',pool:[{code,rank:1,weight:.2,values:{trend_context:.56},checks}]});
  record({day:'2026-12-10',signalId:'close-a',candidates:[{id:order.intentId,code,qty:100,side:'buy',price:10,
    targetQuantity:400,reserve:1015,sizing:{budget:3000,grossRoom:1999,symbolLimit:5000}}]});
  const later={d:'2026-12-11',o:13,c:13.5};
  const missing=review({case_id:trade.id},[later]).detail;
  assert.equal(missing.entry.items.find(row=>row.label===checks[0].label).status,'passed');
  assert.equal(missing.sizing.items.find(row=>row.label==='次日开盘测算数量').status,'missing');
  assert.deepEqual(missing.daily.rows.at(-1).signals[0].checks,checks);
  const session={d:'2026-12-10',o:10,c:10.5};
  const actual=review({case_id:trade.id,start:'2026-12-10',end:'2026-12-10'},[later,session]).detail;
  assert.equal(actual.sizing.items.find(row=>row.label==='次日开盘测算数量').value,'100 股');
  assert.equal(actual.daily.rows.length,1);
  assert.equal(actual.daily.rows[0].signals.some(s=>s.kind==='selected'),false);
  assert.equal(actual.assumptions.items.find(row=>row.label==='案例范围内的日K').value,'2 根');
});

test('split buy fees are added once per fill and one cent over the actual budget is flagged',t=>{
  const {code,fill,review,record}=ledger(t);
  const {order}=fill('2026-12-09','buy',100,10,fee(5,.01,0));
  order.qty=order.filled=200;
  fill('2026-12-09','buy',100,10,fee(0,.01,0),order);
  const candidate={id:order.intentId,code,qty:200,side:'buy',reserve:2010,sizing:{budget:2005.01}};
  record({day:order.day,signalId:'a',candidates:[candidate]});
  const {cases:[row]}=review();
  assert.equal(row.riskExceeded,true);
  assert.equal(row.riskCheckAvailable,true);
  assert.equal(row.remainingCost,2005.02);
  fill('2026-12-10','buy',100,11);
  assert.equal(review().cases[0].riskCheckAvailable,false);
  assert.equal(review().cases[0].riskExceeded,true);
});

test('next open uses the exchange calendar ahead of a delayed order and never substitutes the fill price',t=>{
  const {projectRoot,code,fill,review,record}=ledger(t);
  const {order,trade}=fill('2026-12-11','buy',100,12);
  record({day:'2026-12-09',signalId:'signal',pool:[{code,rank:2}]});
  record({day:order.day,signalId:'signal',candidates:[{code,side:'buy',qty:100,id:order.intentId,
    sizing:{budget:2200,targetQuantity:300}}]});
  writeFileSync(join(paperDeskRoot(projectRoot),'calendar.json'),JSON.stringify({dates:['2026-12-09','2026-12-10','2026-12-11']}));
  const daily=[{d:'2026-12-10',o:10,c:11},{d:'2026-12-11',o:12,c:12.5}];
  const items=review({case_id:trade.id},daily).detail.sizing.items;
  assert.equal(items.find(row=>row.label==='次日开盘测算数量').value,'200 股');
  assert.equal(items.find(row=>row.label==='该日不复权开盘价').value,'10.00');
  assert.equal(items.find(row=>row.label==='买入交易日开盘价').value,'12.00');
});

test('same stock and date retain previous execution and next selection without changing the original entry',t=>{
  const {code,fill,review,record}=ledger(t);
  const {order,trade}=fill('2026-12-10','buy',100,12);
  const a={signalId:'A',sourceDay:'2026-12-09',signalDay:order.day};
  record({...a,day:a.sourceDay,pool:[{code,rank:4,reason:'首次入选'}]});
  record({...a,day:order.day,candidates:[{code,side:'buy',qty:100,id:order.intentId,price:12,
    sourceTime:'2026-12-10T09:30:00+08:00',cap:12.05,reserve:1210}]});
  record({day:order.day,signalId:'B',sourceDay:order.day,signalDay:'2026-12-11',
    pool:[{code,rank:1,reason:'再次入选',values:{trend_context:.55}}]});
  const {detail}=review({case_id:trade.id});
  assert.equal(detail.entry.items.find(item=>item.label==='策略目标排名').value,'第 4 位');
  const day=detail.daily.rows.find(row=>row.date===order.day);
  assert.equal(day.signals.find(s=>s.status==='candidate').signalId,'A');
  assert.equal(day.signals.find(s=>s.status==='candidate').cap,12.05);
  assert.equal(day.signals.find(s=>s.kind==='selected').signalId,'B');
  assert.equal(day.signals.find(s=>s.kind==='selected').rank,1);
  assert.equal(day.signals.filter(s=>s.status==='filled').length,1);
});

test('archived selection is shown only when its checksum, strategy, and execution session match the decision',t=>{
  const {projectRoot,account,code,fill,review}=ledger(t);
  const {order,trade}=fill('2026-12-10','buy',100,10);
  const saved={schema:'paper.market-screen.v1',id:randomUUID(),strategyId:'paper_kline_adjusted_screen_v1',strategyVersion:'kline-market-adjusted.v1',
    dataDate:'2026-12-09',nextSession:order.day,selected:[{code,rank:2,target_weight:.1,values:{trend_context:.52}}],
    formula:{thresholds:{trend_context_min:.45}}};
  const checksum=paperHash(saved);
  const source={strategy_id:saved.strategyId,strategy_version:saved.strategyVersion,signal_id:'archived',signal_date:order.day,
    metadata:{screen_id:saved.id,screen_checksum:checksum,selection_date:saved.dataDate},portfolio:[{symbol:code,rank:2,target_weight:.1}]};
  const evidence={schema:'paper.automation-decision.v1',accountId:account.id,mode:'strategy',identity:paperHash(source),
    source,sourceHash:paperHash(source),rows:[{id:order.intentId,code,qty:100,side:'buy'}]};
  order.signalId='ab-'+'a'.repeat(48);
  const dir=join(paperDeskRoot(projectRoot,'strategy'),'decisions'),screen=join(paperDeskRoot(projectRoot),'paper-auto-screen');
  mkdirSync(dir,{recursive:true});mkdirSync(screen,{recursive:true});
  writeFileSync(join(dir,order.signalId+'.json'),JSON.stringify(evidence));
  const path=join(screen,saved.id+'.json');
  writeFileSync(path,JSON.stringify({...saved,checksum}));
  const data=()=>review({case_id:trade.id}).detail;
  assert.equal(data().daily.rows.at(-1).signals[0].checks[0].status,'passed');
  assert.equal(data().entry.items.find(row=>row.label==='趋势分数 ≥ 0.45').value,.52);
  writeFileSync(path,JSON.stringify({...saved,checksum,nextSession:'2026-12-15'}));
  assert.equal(data().entry.items.some(row=>row.label==='趋势分数 ≥ 0.45'),false);
});

test('strategy and AI review reconcile to the actual automation ledgers after multiple simulated sessions',t=>{
  const projectRoot=temp(t),automation=createPaperAutomation({projectRoot,timers:false});
  t.after(()=>automation.dispose());
  for(const mode of ['strategy','ai']){
    const act=(action,params={})=>{
      const lane=automation.status().lanes[mode];
      return automation.action({mode,action,account_id:lane.account.id??null,revision:lane.revision,request_id:randomUUID(),...params});
    };
    act('create',{source:'demo',initialCash:100000});
    act('start',{autoBuy:true,autoSell:true});act('advance');
    for(let i=0;i<3;i++){act('next-day');act('advance');}
    const account=automation.status().lanes[mode].account,review=(params={})=>buildPaperReview({projectRoot,mode,account,
      query:{account_id:account.id,...params},dailyProvider:()=>assert.fail('SIM must not request project stock data')});
    const {cases}=review();
    const sum=key=>cases.reduce((total,row)=>total+Math.round((row[key]||0)*100),0);
    assert.equal(sum('realizedPnl'),Math.round(account.realized*100));
    assert.equal(sum('unrealizedPnl'),Math.round(account.unrealized*100));
    assert.equal(sum('totalPnl'),Math.round(account.pnl*100));
    const closed=cases.find(row=>row.status==='closed');
    assert.ok(closed&&cases.some(row=>row.status==='open'));
    const {detail}=review({case_id:closed.id});
    assert.ok(detail.riskCheckAvailable);
    assert.ok(detail.daily.rows.every(row=>row.close===null));
    assert.equal(detail.sizing.items.find(item=>item.label==='次日开盘测算数量').status,'missing');
    assert.equal(detail.daily.rows.flatMap(row=>row.signals).filter(s=>s.status==='filled').length,detail.holding.records.length);
    assert.equal(detail.holding.records[0].price,account.trades.find(trade=>trade.id===closed.id).price);
    assert.equal(automation.status().lanes[mode].account.revision,account.revision);
  }
});

