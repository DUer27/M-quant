import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const root = new URL('../paper-terminal/',import.meta.url);
const scripts=['utils','feed','indicators','series','chart','account','order-reports','ui','intraday-dialog','events','boot','replay-ui'];
export function terminal({tradePoints=false}={}) {
  const html=readFileSync(new URL('index.html',root),'utf8'), nodes=new Map();
  const calls=[],stored=new Map(),intervals=[];
  let frames=[], levels=0;
  const ctx=new Proxy({}, {get:(o,k)=>o[k] || ((...args)=>{
    for(const a of args) if(typeof a==='number') assert.ok(Number.isFinite(a), `${k}: nonfinite coordinate`);
    calls.push([k,...args]);
    if(k==='save') levels++; if(k==='restore') {levels--;assert.ok(levels>=0,'unbalanced Canvas restore');}
    if(k==='measureText')return{width:30};if(k==='createLinearGradient')return{addColorStop(){}};
  }),set:(o,k,v)=>{o[k]=v;return true;}});
  for(const [,id] of html.matchAll(/id="([^"]+)"/g)) {
    const classes=new Set();
    nodes.set(id,{id,style:{},dataset:{},textContent:'',innerHTML:'',value:id==='inpQty'?'100':id==='inpPrice'?'0':'',disabled:false,handlers:{},scrollTop:0,
      classList:{add:x=>classes.add(x),remove:x=>classes.delete(x),toggle:(x,b)=>b?classes.add(x):classes.delete(x),contains:x=>classes.has(x)},
      addEventListener(name,fn){this.handlers[name]=fn;},setAttribute(name,value){this[name]=value;},click(){return this.handlers.click?.();},focus(){document.activeElement=this;},showModal(){this.open=true;document.activeElement=this;},close(){this.open=false;this.handlers.close?.();},querySelectorAll:()=>[],querySelector:()=>null,getBoundingClientRect:()=>({width:900,height:480,left:0,top:0}),getContext:()=>ctx});
  }
  const document={getElementById:id=>nodes.get(id)||null,querySelector:s=>s.startsWith('#')?nodes.get(s.slice(1))||null:null,querySelectorAll:()=>[],addEventListener(){},activeElement:null,hidden:false};
  const context=vm.createContext({document,window:{addEventListener(){},devicePixelRatio:1},localStorage:{getItem:k=>stored.get(k)||null,setItem:(k,v)=>stored.set(k,v)},Intl,Date,URLSearchParams,AbortController,
    setTimeout:()=>1,clearTimeout(){},setInterval:fn=>{intervals.push(fn);return 1;},requestAnimationFrame:fn=>{frames.push(fn);return 1;},fetch:async()=>{throw Error('unexpected network');}});
  const selected=tradePoints?[...scripts.slice(0,4),'trade-points',...scripts.slice(4),'trade-points-native']:scripts;
  for(const name of selected)vm.runInContext(readFileSync(new URL(`assets/js/${name}.js`,root),'utf8'),context,{filename:name+'.js'});
  vm.runInContext('cacheEls();',context);
  const run=s=>vm.runInContext(s,context), load=data=>{context.data=data;return run('start(data)');};
  const flush=()=>{const pending=frames;frames=[];pending.forEach(fn=>fn());};
  return{context,run,load,nodes,calls,stored,flush,intervals,balanced:()=>assert.equal(levels,0)};
}
