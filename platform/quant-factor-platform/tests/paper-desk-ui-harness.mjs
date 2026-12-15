import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {randomUUID} from 'node:crypto';
const root=new URL('../paper-terminal/',import.meta.url);
function elementAttributes(markup){
  const attributes=new Map(Array.from(markup.matchAll(/([\w-]+)="([^"]*)"/g),m=>[m[1],m[2]]));
  const dataset={};
  for(const [name,value] of attributes){
    if(name.startsWith('data-'))dataset[name.slice(5).replace(/-(\w)/g,(_,c)=>c.toUpperCase())]=value;
  }
  return {
    dataset,href:attributes.get('href'),target:attributes.get('target'),
    setAttribute(name,value){attributes.set(name,String(value));},
    getAttribute(name){return attributes.get(name)??null;},
    removeAttribute(name){attributes.delete(name);},
  };
}
export async function deskUI(desk,{stored=new Map(),failAfterCommit=false,liveFeed,accountSetup,marketScreen,setupCatalog={strategies:[]},now,setupAuthExpired=false,collectionLink,intradayTrader,strategyCollection,embedded=false}={}) {
  const html=readFileSync(new URL('continuous.html',root),'utf8'),nodes=new Map(),calls=[],canvas=[],downloads=[],intervals=[];let fail=failAfterCommit;
  const draw=new Proxy({}, {get:(o,k)=>o[k]||((...args)=>{for(const v of args)if(typeof v==='number')assert.ok(Number.isFinite(v),'Canvas '+k+' finite');canvas.push([k,...args]);}),set:(o,k,v)=>(o[k]=v,true)});
  for(const match of html.matchAll(/<(\w+)\b([^>]*\bid="([^"]+)"[^>]*)>/g)){
    const [,tag,attrs,id]=match;let value=attrs.match(/\bvalue="([^"]*)"/)?.[1]||'',inner='';if(tag==='select')value=html.slice(match.index).match(/<option value="([^"]*)"/)?.[1]||'';
    const node={id,value,hidden:/\bhidden\b/.test(attrs),disabled:/\bdisabled\b/.test(attrs),checked:false,clientWidth:650,textContent:'',className:'',getContext:()=>draw,click(){downloads.push({href:this.href,download:this.download});},
      ...elementAttributes(attrs),
    };
    if(tag==='a')node.textContent=html.slice(match.index+match[0].length).split('</a>',1)[0].replace(/<[^>]*>/g,'').trim();
    Object.defineProperty(node,'innerHTML',{get:()=>inner,set:v=>{inner=v;if(tag==='select'&&!new RegExp('value="'+node.value+'"').test(v))node.value=v.match(/value="([^"]*)"/)?.[1]||'';}});nodes.set(id,node);
  }
  const get=id=>nodes.get(id);
  const flowMarkup=html.match(/<nav\b[^>]*id="workspaceFlow"[^>]*>([\s\S]*?)<\/nav>/)[1];
  const flowLinks=Array.from(flowMarkup.matchAll(/<a\b([^>]*\bdata-page-link="[^"]+"[^>]*)>/g),
    match=>elementAttributes(match[1]));
  const fetch=async(url,options={})=>{calls.push({url,options});const parsed=new URL(url,'http://localhost'),name=parsed.pathname.split('/').at(-1),body=options.body?JSON.parse(options.body):{};let result,status=200;
    if(name==='setup-preview'&&setupAuthExpired)return {ok:false,status:401,json:async()=>({error:'未登录'})};
    try{if(options.method==='POST'){if(name==='begin')result=desk.begin(body);else if(name==='action')result=desk.action(body);else if(name==='manage')result=desk.manage(body);else if(name==='restore')result=desk.restore(body);else if(name==='preview')result=desk.preview(body);else if(name==='setup-preview'&&accountSetup)result=accountSetup.preview(body);else if(name==='setup-create'&&accountSetup)result=accountSetup.create(body);else if(name==='collection-start'&&collectionLink)result=collectionLink.start(body);else if(name==='intraday-pause'&&collectionLink)result=collectionLink.pause();else if(name==='live-once'&&liveFeed)result=await liveFeed.once(body);else if(name==='live-start'&&liveFeed)result=liveFeed.start(body);else if(name==='live-pause'&&liveFeed)result=liveFeed.pause();else throw Error('Unknown write '+name);if(fail&&name==='action'){fail=false;throw Object.assign(Error('connection lost after save'),{network:true});}}
    else if(parsed.pathname==='/paper/api/strategy-collection/status')result=strategyCollection?.status()||{enabled:false};
    else if(name==='collection-state')result=collectionLink?.status()||{enabled:false};
    else if(name==='intraday-state')result=intradayTrader?.status()||{running:false};
    else if(name==='screen-state')result=marketScreen?.status()||{state:'idle',running:false,coverage:{},result:null};
    else if(name==='screen-result')result=marketScreen?.details(Object.fromEntries(parsed.searchParams));
    else if(name==='setup-catalog')result=setupCatalog;
    else result=name==='live-state'?(liveFeed?.status()||{running:false,active:false}):name==='live-report'?{ok:false,message:'fixture not live'}:name==='state'?desk.status():name==='accounts'?desk.accounts():name==='selfcheck'?{ok:true,checkedAt:'2026-12-02T00:00:00Z',summary:'virtual fixture'}:name==='export'?desk.exportAccount():name==='receipt'?desk.receipt(Object.fromEntries(parsed.searchParams)):name==='contract'?desk.contract():null;
    }catch(error){if(error.network)throw error;status=400;result={error:error.message};}result=await result;return {ok:status===200,status,json:async()=>JSON.parse(JSON.stringify(result))};};
  const clickHandlers=[],messages=[];
  const doc={getElementById:get,querySelectorAll:selector=>selector==='#workspaceFlow [data-page-link]'?flowLinks:[],hidden:false,
    documentElement:{dataset:{embedded:String(embedded)}},
    addEventListener(name,handler){if(name==='click')clickHandlers.push(handler);},
    createElement:()=>({click(){downloads.push({href:this.href,download:this.download});}})};
  function clickLink(link,modifiers={}){
    const event={target:{closest:selector=>selector.includes('[data-page-link]')?link:null},
      defaultPrevented:false,preventDefault(){this.defaultPrevented=true;},...modifiers};
    for(const handler of clickHandlers)handler(event);
    return event.defaultPrevented;
  }
  const BlobStub=class{constructor(parts,options){this.parts=parts;this.options=options;downloads.push(this);}};
  const Clock=now?class extends Date{constructor(...args){super(...(args.length?args:[now()]));}static now(){return +now();}}:Date;
  const window={devicePixelRatio:2,addEventListener(){}};const context=vm.createContext({document:doc,window,crypto:{randomUUID},Intl,Date:Clock,URL,AbortController,Blob:BlobStub,localStorage:{getItem:k=>stored.get(k)||null,setItem:(k,v)=>stored.set(k,v),removeItem:k=>stored.delete(k)},fetch,encodeURIComponent,console,setTimeout:()=>1,clearTimeout(){},setInterval:fn=>(intervals.push(fn),1)});
  // Blob URLs are browser-owned; the fixture captures their contents instead of opening files.
  if(embedded)Object.assign(window,{
    location:new URL('http://localhost/paper/continuous/?embedded=1'),
    parent:{postMessage:(data,origin)=>messages.push({data:structuredClone(data),origin})},
    requestAnimationFrame:()=>1,
  });
  context.URL=class extends URL{static createObjectURL(){return 'blob:test';}static revokeObjectURL(){}};
  vm.runInContext(readFileSync(new URL('assets/js/continuous.js',root),'utf8'),context,{filename:'continuous.js'});
  const flush=async()=>{for(let i=0;i<8;i++)await new Promise(r=>setImmediate(r));};await flush();
  const click=async(id)=>{assert.ok(get(id),'Missing '+id);assert.equal(!!get(id).disabled,false,id+' enabled');await get(id).onclick?.();await flush();};
  return {get,nodes,flowLinks,clickLink,messages,context,stored,calls,canvas,downloads,intervals,flush,click,ui:window.PaperDeskUI,submit:async(id)=>{get(id).onsubmit({preventDefault(){}});await flush();}};
}
