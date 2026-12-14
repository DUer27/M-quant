import test from 'node:test';
import assert from 'node:assert/strict';
import {mountPaperWorkspace,paperFrameRoute} from '../assets/paper-workspace.js';

function fixture(){
  const events=new Map(),frameEvents=new Map(),messages=[],sources=[];
  const flow={hidden:false},panel={hidden:true},frame={src:null,style:{},contentWindow:{postMessage:(value,origin)=>messages.push({value,origin})},getAttribute(){return this.src;},setAttribute(name,value){assert.equal(name,'src');this.src=value;sources.push(value);},addEventListener:(name,fn)=>frameEvents.set(name,fn),removeEventListener:name=>frameEvents.delete(name)};
  let active=true;const root={dataset:{},classList:{contains:()=>active},querySelector:selector=>({'#paper-flow':flow,'#paper-function':panel,'#paper-function-frame':frame})[selector]};
  const host={location:{hash:'#paper',origin:'http://localhost'},scrollTo(){},addEventListener:(name,fn)=>events.set(name,fn),removeEventListener:name=>events.delete(name)};
  const ui=mountPaperWorkspace({root,host}),navigate=hash=>{host.location.hash=hash;ui.sync();},message=data=>events.get('message')({origin:host.location.origin,source:frame.contentWindow,data});
  return {ui,events,frameEvents,messages,sources,flow,panel,frame,root,host,navigate,message,deactivate:()=>active=false};
}

test('flow is a clean platform view and function navigation reuses one mounted desk',()=>{
  const f=fixture();assert.equal(f.flow.hidden,false);assert.equal(f.panel.hidden,true);assert.equal(f.sources.length,0);
  f.navigate('#paper/screen');assert.deepEqual(f.sources,['/paper/continuous/?embedded=1#screen']);assert.equal(f.flow.hidden,true);assert.equal(f.panel.hidden,false);
  f.navigate('#paper/setup');assert.equal(f.sources.length,1);f.frameEvents.get('load')();assert.equal(f.messages.at(-1).value.page,'setup');
  f.navigate('#paper');assert.equal(f.panel.hidden,true);f.navigate('#paper/monitor');assert.equal(f.sources.length,1);assert.equal(f.messages.at(-1).value.page,'monitor');
  f.deactivate();f.navigate('#data-collection');assert.equal(f.sources.length,1);f.ui.dispose();assert.equal(f.events.size,0);
});

test('only the same frame can navigate and delayed hidden-frame messages cannot reopen a function',()=>{
  const f=fixture();f.navigate('#paper/setup');f.message({type:'paper-workspace:route',page:'screen'});assert.equal(f.host.location.hash,'#paper/setup');f.frameEvents.get('load')();
  for(const event of [{origin:'https://example.com',source:f.frame.contentWindow},{origin:f.host.location.origin,source:{}}])f.events.get('message')({...event,data:{type:'paper-workspace:route',page:'execution'}});
  assert.equal(f.host.location.hash,'#paper/setup');f.message({type:'paper-workspace:route',page:'constructor'});assert.equal(f.host.location.hash,'#paper/setup');
  f.message({type:'paper-workspace:route',page:'execution'});assert.equal(f.host.location.hash,'#paper/execution');
  f.navigate('#paper');f.message({type:'paper-workspace:route',page:'monitor'});assert.equal(f.host.location.hash,'#paper');
});

test('frame sizing is bounded and does not reload forms or mutate account state',()=>{
  const f=fixture();f.navigate('#paper/monitor');f.frameEvents.get('load')();
  f.message({type:'paper-workspace:height',height:900});assert.equal(f.frame.style.height,'904px');
  f.message({type:'paper-workspace:height',height:Infinity});assert.equal(f.frame.style.height,'904px');
  f.message({type:'paper-workspace:height',height:1e8});assert.equal(f.frame.style.height,'30000px');
  assert.equal(f.sources.length,1);assert.ok(f.messages.every(m=>m.value.type==='paper-workspace:navigate'));
});

test('a platform page loaded inside a feature exits to the parent and restores the reusable frame',()=>{
  const f=fixture();f.navigate('#paper/setup');f.frameEvents.get('load')();
  f.frame.contentWindow.location={href:'http://localhost/#paper'};
  f.frameEvents.get('load')();
  assert.equal(f.host.location.hash,'#paper');
  assert.deepEqual(f.sources,['/paper/continuous/?embedded=1#setup','/paper/continuous/?embedded=1#setup']);
  // The replacement page must not be treated as an initialized paper desk.
  f.message({type:'paper-workspace:route',page:'monitor'});assert.equal(f.host.location.hash,'#paper');
  f.frame.contentWindow.location.href='http://localhost/paper/continuous/?embedded=1#setup';
  f.frameEvents.get('load')();f.navigate('#paper/monitor');
  assert.equal(f.messages.at(-1).value.page,'monitor');assert.equal(f.sources.length,2);
});

test('hidden-frame redirects cannot navigate the parent, while platform exits retain the destination',()=>{
  const f=fixture();f.navigate('#paper/monitor');f.frameEvents.get('load')();
  f.frame.contentWindow.location={href:'http://localhost/index.html#data-collection'};
  f.navigate('#paper');f.frameEvents.get('load')();assert.equal(f.host.location.href,undefined);
  f.navigate('#paper/monitor');f.frameEvents.get('load')();
  assert.equal(f.host.location.href,'http://localhost/index.html#data-collection');
  const g=fixture();g.navigate('#paper/setup');g.deactivate();
  g.frame.contentWindow.location={href:'http://localhost/#paper'};g.frameEvents.get('load')();
  assert.equal(g.host.location.hash,'#paper/setup');assert.equal(g.sources.length,2);
});

test('feature nodes use the existing execution modes and manual controls without introducing new accounts',()=>{
  assert.equal(paperFrameRoute('step').url,'/paper/backtest/?embedded=1&mode=step');
  assert.equal(paperFrameRoute('backtest').url,'/paper/backtest/?embedded=1&mode=history');
  assert.equal(paperFrameRoute('autosync').url,'/paper/backtest/?embedded=1&mode=auto');
  assert.equal(paperFrameRoute('observe').kind,paperFrameRoute('replay').kind);
  assert.equal(paperFrameRoute('data').url,'/paper/backtest-data/?embedded=1');
  assert.deepEqual(paperFrameRoute('orders'),{kind:'desk',page:'monitor',target:'ordersPanel',url:'/paper/continuous/?embedded=1#monitor'});
  assert.equal(paperFrameRoute('manual').target,'manualOrder');assert.equal(paperFrameRoute('virtual').target,'virtualControls');
  assert.deepEqual(paperFrameRoute('plan'),{kind:'desk',page:'plan',target:undefined,url:'/paper/continuous/?embedded=1#plan'});
});

test('legacy feature frames mount only on demand and cannot route when another feature is active',()=>{
  const events=new Map(),sources=[],sent=[];
  const frame=kind=>({hidden:true,style:{},source:null,handlers:{},contentWindow:{postMessage:data=>sent.push({kind,data})},getAttribute(){return this.source;},setAttribute(name,value){this.source=value;sources.push({kind,value});},addEventListener(name,fn){this.handlers[name]=fn;},removeEventListener(){}});
  const frames={desk:frame('desk'),terminal:frame('terminal'),step:frame('step')},nodes={'#paper-flow':{},'#paper-function':{},'#paper-function-frame':frames.desk,'#paper-terminal-frame':frames.terminal,'#paper-step-frame':frames.step};
  const root={dataset:{},classList:{contains:()=>true},querySelector:s=>nodes[s]},host={location:{hash:'#paper',origin:'http://localhost'},addEventListener:(n,fn)=>events.set(n,fn),removeEventListener:n=>events.delete(n)};
  const ui=mountPaperWorkspace({root,host}),navigate=page=>{host.location.hash='#paper/'+page;ui.sync();};assert.equal(sources.length,0);
  navigate('observe');frames.terminal.handlers.load();navigate('replay');assert.equal(sources.length,1);assert.equal(sent.at(-1).data.page,'replay');
  navigate('step');frames.step.handlers.load();assert.equal(frames.terminal.hidden,true);assert.equal(frames.step.hidden,false);
  events.get('message')({origin:host.location.origin,source:frames.terminal.contentWindow,data:{type:'paper-workspace:route',page:'observe'}});assert.equal(host.location.hash,'#paper/step');
  navigate('orders');frames.desk.handlers.load();assert.equal(sent.at(-1).data.target,'ordersPanel');assert.equal(sources.length,3);ui.dispose();
});

test('the linked observation opens the strategy source on a new or reused terminal and rejects arbitrary source requests',()=>{
  const events=new Map(),sent=[],sources=[];
  const makeFrame=kind=>({hidden:true,style:{},source:null,handlers:{},contentWindow:{postMessage:data=>sent.push({kind,data})},getAttribute(){return this.source;},setAttribute(name,value){this.source=value;sources.push({kind,value});},addEventListener(name,fn){this.handlers[name]=fn;},removeEventListener(){}});
  const desk=makeFrame('desk'),terminal=makeFrame('terminal'),nodes={'#paper-flow':{},'#paper-function':{},'#paper-function-frame':desk,'#paper-terminal-frame':terminal};
  const host={location:{hash:'#paper/execution',origin:'http://localhost'},addEventListener:(n,fn)=>events.set(n,fn),removeEventListener:n=>events.delete(n)};
  const ui=mountPaperWorkspace({root:{dataset:{},classList:{contains:()=>true},querySelector:s=>nodes[s]},host});desk.handlers.load();
  const request=source=>events.get('message')({origin:host.location.origin,source:desk.contentWindow,data:{type:'paper-workspace:route',page:'observe',source}});
  request('sina');assert.equal(host.location.hash,'#paper/execution');request('strategy-collection');ui.sync();
  assert.equal(terminal.source,'/paper/?embedded=1&panel=observe&source=strategy-collection');terminal.handlers.load();assert.equal(sent.at(-1).data.source,'strategy-collection');
  host.location.hash='#paper/execution';ui.sync();request('strategy-collection');ui.sync();assert.equal(sources.length,2);assert.equal(sent.at(-1).data.source,'strategy-collection');
  ui.sync();assert.equal(sent.at(-1).data.source,undefined);ui.dispose();
});
