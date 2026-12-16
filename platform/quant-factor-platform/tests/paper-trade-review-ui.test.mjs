import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const script=readFileSync(new URL('../paper-terminal/assets/js/paper-trade-review.js',import.meta.url),'utf8');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
function cell(){return {dataset:{},classList:{toggle(){}},handlers:{},disabled:false,value:'',innerHTML:'',textContent:'',setAttribute(){},querySelector(){return cell();},addEventListener(type,fn){this.handlers[type]=fn;}};}

test('review UI loads selected case and renders labeled daily signals, P&L and quote assumptions',async()=>{
  const accountId='00000000-0000-4000-8000-000000000001';
  const calls=[],content=cell(),status=cell(),choice=cell(),security=cell(),query=cell(),start=cell(),end=cell(),readout=cell(),cursor=cell();
  const filters=['all','profit','loss','risk','open'].map(filter=>{const button=cell();button.dataset.filter=filter;button.querySelector=()=>cell();return button;});
  const host={innerHTML:'',handlers:{},addEventListener(type,fn){this.handlers[type]=fn;},querySelector(selector){return ({'[data-ptr="content"]':content,'[data-ptr="status"]':status,'[data-ptr="choice"]':choice,'[data-ptr="security"]':security,'[data-ptr="query"]':query,'[data-ptr="start"]':start,'[data-ptr="end"]':end,'[data-ptr="cursor"]':cursor,'[data-ptr="readout"]':readout})[selector]||cell();},querySelectorAll(selector){return selector==='[data-ptr="filter"]'?filters:[];}};
  cursor.value='1';
  const daily={code:'600000',name:'浦发银行',note:'本地不复权日K',rows:[
    {date:'2026-12-10',open:10,high:10.5,low:9.9,close:10.2,volume:100,signals:[{kind:'selected',status:'selected',label:'入选',reason:'实际策略排名',rank:1,weight:.2,time:'2026-12-09T15:00:00+08:00'}]},
    {date:'2026-12-11',open:10.3,high:11,low:10.2,close:10.9,volume:200,signals:[{kind:'buy',status:'filled',label:'买入成交',qty:100,price:10.4,time:'2026-12-11T09:35:00+08:00'}]}]};
  const detail={id:'case-id',code:'600000',name:'浦发银行',status:'closed',openedOn:'2026-12-11',closedOn:'2026-12-12',buyQty:100,sellQty:100,remainingQty:0,netPnl:50,returnPct:4.8,
    entry:{items:[{label:'当天排名',value:'第1位',status:'passed'}]},sizing:{items:[{label:'次日开盘测算数量',value:'100 股',status:'passed'}]},
    holding:{items:[{label:'离场原因',value:'候选信号',status:'passed'}],records:[{date:'2026-12-11',time:'2026-12-11T09:35:00+08:00',side:'buy',price:10.4,value:'100 股 × 10.40 元',source:'新浪',reason:'策略触发'}]},
    pnl:{items:[{label:'净盈亏',value:'50.00 元',status:'passed'}]},
    assumptions:{items:[{label:'成交量估算',value:'按盘口与新增量',status:'warning'}],records:[]},daily};
  const responseFor=path=>path.includes('case_id=')?{detail}:{accountId,securities:[{code:'600000',name:'浦发银行'}],cases:[{id:'case-id',code:'600000',name:'浦发银行',status:'closed',openedOn:'2026-12-11',closedOn:'2026-12-12',buyQty:100,sellQty:100,remainingQty:0,netPnl:50,returnPct:4.8}],brokerExecutionAllowed:false};
  const fetch=async path=>{calls.push(path);return {ok:true,status:200,headers:{get:()=> 'application/json'},json:async()=>responseFor(path)};};
  const window={};
  vm.runInNewContext(script,{window,fetch,AbortController,URLSearchParams,setTimeout,clearTimeout,Date,Number,Math,String,Object,Array,Map});
  window.PaperTradeReview.mount(host,{mode:'strategy',accountId,revision:1});
  await settle();await settle();
  assert.equal(calls.length,2);
  assert.match(calls[1],/case_id=case-id/);
  assert.match(content.innerHTML,/收盘选股条件与当时信号/);
  assert.match(content.innerHTML,/次日开盘测算数量/);
  assert.match(content.innerHTML,/净盈亏/);
  assert.match(content.innerHTML,/行情抽查范围与成交假设/);
  assert.match(content.innerHTML,/data-tone="selected"/);
  assert.match(content.innerHTML,/浦发银行/);
});

function interactive(){
  const fields=Object.fromEntries(['content','status','choice','security','query','start','end','open'].map(key=>[key,cell()]));
  fields.content.querySelector=()=>null;
  const host=cell();
  const buttons=['all','profit','loss','risk','open'].map(filter=>{
    const btn=cell(),count=cell();btn.dataset={ptr:'filter',filter};btn.querySelector=()=>count;return btn;
  });
  host.querySelectorAll=()=>buttons;
  host.querySelector=selector=>fields[selector.split('"')[1]];
  const stocks=[{code:'600000',name:'浦发银行'},{code:'600036',name:'招商银行'},{code:'600519',name:'贵州茅台'}];
  const cases=stocks.slice(0,2).map((stock,i)=>({...stock,id:`case-${i}`,status:'closed',openedOn:'2026-12-11',closedOn:'2026-12-14',netPnl:i?-10:20,buyQty:100,sellQty:100,remainingQty:0}));
  const calls=[],window={};let delay=null;
  const fetch=async (url,opts)=>{
    assert.equal(opts.method,'GET');
    const query=Object.fromEntries(new URL(url,'http://localhost').searchParams);calls.push(query);
    if(delay&&query.case_id){const task=delay;delay=null;await task;}
    const item=cases.find(row=>row.id===query.case_id);
    const result={accountId:query.account_id,securities:stocks,cases};
    const stock=item||stocks.find(row=>row.code===query.code);
    if(stock){
      const daily={...stock,rows:[{date:'2026-12-14',close:10.5,ma20:10.2,signals:[{kind:'sell',side:'sell',status:'filled',label:'卖出成交',price:10.4}]},
        {date:'2026-12-11',close:10,signals:[{kind:'selected',status:'selected',label:'入选',reason:'<选中>'},{kind:'order',side:'buy',label:'买入委托'}]}]};
      if(item)result.detail={...item,daily,entry:{note:query.mode+' 的信号'},holding:{records:[{date:'2026-12-11',side:'buy',price:10.1,value:'100 股 × 10.10'}]},assumptions:{records:[{date:'2026-12-11',side:'buy',value:'腾讯',reason:'模拟容量 100 股'}]}};
      else result.daily=daily;
    }
    return {ok:true,status:200,json:async()=>result};
  };
  vm.runInNewContext(script,{window,fetch,AbortController,URLSearchParams,setTimeout,clearTimeout});
  const mount=async(options={})=>{window.PaperTradeReview.mount(host,{accountId:'one',mode:'strategy',revision:1,...options});await settle();};
  const click=async(ptr,filter)=>{host.handlers.click({target:{closest:()=>({dataset:{ptr,filter}})}});await settle();};
  const input=async(key,value)=>{fields[key].value=value;host.handlers[key==='query'?'input':'change']({target:{value,matches:selector=>selector===`[data-ptr="${key}"]`}});await settle();};
  return {host,calls,fields,buttons,window,mount,click,input,delay:task=>{delay=task;}};
}

test('review category counts follow explicit stock selection, signal-only stocks reload and exact queries work',async()=>{
  const h=interactive();await h.mount();
  assert.equal(h.fields.security.value,'');
  assert.equal(h.buttons[0].querySelector().textContent,'2');
  assert.match(h.fields.content.innerHTML,/卖出成交/);
  assert.match(h.fields.content.innerHTML,/买入委托/);
  assert.match(h.fields.content.innerHTML,/data-side="sell"/);
  assert.match(h.fields.content.innerHTML,/&lt;选中&gt;/);
  assert.match(h.fields.content.innerHTML,/data-line="ma20" d="M/);
  assert.match(h.fields.content.innerHTML,/交叉核对与可成交量/);
  const cy=Number(h.fields.content.innerHTML.match(/<circle cx="[^"]+" cy="([^"]+)"/)[1]);
  assert.ok(cy>0&&cy<240);
  await h.click('filter','loss');assert.equal(h.calls.at(-1).case_id,'case-1');
  await h.input('security','600519');assert.equal(h.calls.at(-1).code,'600519');
  assert.match(h.fields.content.innerHTML,/贵州茅台/);assert.ok(h.fields.choice.disabled);
  const count=h.calls.length;await h.click('reload');assert.equal(h.calls.length,count+2);assert.equal(h.calls.at(-1).code,'600519');
  await h.input('query','浦发 600000.SH');assert.equal(h.calls.at(-1).case_id,'case-0');
  assert.equal(h.buttons[0].querySelector().textContent,'1');
  await h.input('query','');await h.input('choice','case-1');assert.equal(h.calls.at(-1).case_id,'case-1');
  await h.input('query','999999');assert.match(h.fields.content.innerHTML,/没有匹配/);
});

test('review ranges validate, reset and keep the selected case, late responses never cross accounts',async()=>{
  const h=interactive();await h.mount();
  h.fields.start.value='2026-12-15';h.fields.end.value='2026-12-14';
  await h.click('range');assert.match(h.fields.status.textContent,/不能晚于/);assert.equal(h.calls.length,2);
  h.fields.start.value='2026-12-14';await h.click('range');
  assert.equal(h.calls.at(-1).case_id,'case-0');assert.equal(h.calls.at(-1).start,'2026-12-14');
  await h.click('reset');assert.equal(h.calls.at(-1).start,undefined);
  let release;h.delay(new Promise(resolve=>{release=resolve;}));
  await h.input('choice','case-1');await h.mount({mode:'ai',accountId:'two'});release();await settle();
  assert.match(h.fields.content.innerHTML,/ai 的信号/);assert.doesNotMatch(h.fields.content.innerHTML,/strategy 的信号/);
  assert.equal(h.calls.at(-1).account_id,'two');
});

test('monitor opens the matching stock in review and leaves periodic redraws alone',async()=>{
  const h=interactive();let routed=false;
  await h.mount({monitor:true,openCase:()=>{routed=true;}});
  assert.equal(h.calls.at(-1).code,'600000');assert.equal(h.calls.at(-1).case_id,undefined);
  h.window.PaperTradeReview.selectStock(h.host,'600036');await settle();
  assert.equal(h.calls.at(-1).code,'600036');
  await h.click('open');assert.equal(routed,true);await h.mount();
  assert.equal(h.calls.at(-1).case_id,'case-1');assert.equal(h.fields.security.value,'600036');
  const count=h.calls.length;await h.mount({revision:2});assert.equal(h.calls.length,count);
});
