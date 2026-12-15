import test from 'node:test';
import assert from 'node:assert/strict';
import {mountDataCollectionCenter} from '../assets/data-collection.js';
import {collectionSections} from '../assets/collection-model.js';

function fixture(hash='#data-collection'){
  const old={document:globalThis.document,window:globalThis.window};
  const node=dataset=>({dataset,attrs:{},handlers:{},classList:{toggle(){}},setAttribute(k,v){this.attrs[k]=v;},addEventListener(k,f){this.handlers[k]=f;},focus(){this.focused=true;}});
  const buttons=Object.keys(collectionSections).map(name=>node({collectionTarget:name}));
  const panes=Object.keys(collectionSections).map(name=>({dataset:{collectionPane:name},hidden:true}));
  const subs=Object.entries(collectionSections).flatMap(([view,items])=>items.map(section=>node({collectionSection:view+'/'+section})));
  const leaves=subs.map(button=>({dataset:{collectionLeaf:button.dataset.collectionSection},hidden:true}));
  const events=new Map(),messages=[],history=[],counts={daily:0,intraday:0,workspace:0};let active=true,intradayOptions;
  const frame={attrs:{},style:{},parentElement:null,contentWindow:{postMessage:value=>messages.push(value)},getAttribute(k){return this.attrs[k];},setAttribute(k,v){this.attrs[k]=v;}};
  const hosts=Object.fromEntries(['registry','collector','consumers','quotes','batches'].map(name=>[name,{append(child){child.parentElement=this;}}]));
  const root={classList:{contains:()=>active},querySelectorAll:s=>({'[data-collection-target]':buttons,'[data-collection-pane]':panes,'[data-collection-section]':subs,'[data-collection-leaf]':leaves,'[data-collection-jump]':[]})[s]||[],
    querySelector:s=>s==='#collection-market-center-frame'?frame:s.startsWith('[data-center-host=')?hosts[s.match(/"([^"]+)"/)[1]]:null};
  globalThis.document={hidden:false,querySelector:s=>s==='#data-collection-view'?root:null,addEventListener(){}};
  const record=(method,_a,_b,value)=>{history.push({method,value});window.location.hash=value;};
  globalThis.window={location:{hash,origin:'http://localhost'},history:{pushState:(...args)=>record('push',...args),replaceState:(...args)=>record('replace',...args)},addEventListener:(name,fn)=>events.set(name,fn)};
  const control=mountDataCollectionCenter({mountDaily:()=>({refresh(){counts.daily++;}}),mountIntraday:options=>{intradayOptions=options;return{refresh(){counts.intraday++;}};},mountWorkspace:()=>({refresh(){counts.workspace++;},acceptDaily(){}})});
  return {control,buttons,panes,subs,leaves,frame,events,messages,counts,history,intradayOptions,hide:()=>{active=false;},restore:()=>Object.assign(globalThis,old)};
}

test('collection modules isolate configuration, tasks, quality and chart polling',()=>{
  const f=fixture();try{
    assert.deepEqual(f.control.getRoute(),{view:'overview',section:'overview'});
    f.control.select('stocks');assert.deepEqual(f.control.getRoute(),{view:'config',section:'stocks'});assert.equal(f.intradayOptions.isVisible(),false);
    const before=f.counts.intraday;f.control.select('sources');assert.equal(f.counts.intraday,before);
    f.control.select('charts');assert.equal(f.intradayOptions.isChartVisible(),true);
    f.control.select('quality','daily');assert.equal(f.intradayOptions.isVisible(),false);
    f.control.select('quality','minute');assert.equal(f.intradayOptions.isQualityVisible(),true);
    assert.equal(f.panes.filter(p=>!p.hidden).length,1);assert.equal(f.leaves.filter(p=>!p.hidden).length,1);
  }finally{f.restore();}
});

test('legacy links normalize to a canonical module and one scoped shared iframe',()=>{
  const f=fixture('#data-collection/market-center');try{
    assert.deepEqual(f.control.getRoute(),{view:'config',section:'directory'});assert.equal(f.frame.attrs.src,'/market-center/?embedded=1&section=registry');
    assert.equal(f.messages.at(-1).visible,true);assert.equal(f.counts.intraday,0);
    f.control.select('daily');assert.equal(window.location.hash,'#data-collection/tasks/daily');assert.equal(f.messages.at(-1).visible,false);
    window.location.hash='#data-collection/monitor';f.events.get('hashchange')();assert.deepEqual(f.control.getRoute(),{view:'tasks',section:'intraday'});
    assert.ok(f.messages.some(message=>message.type==='market-center:section'&&message.section==='collector'));
    f.control.select('assets','publication');assert.equal(f.messages.at(-2).section,'consumers');
    f.control.select('tasks','records');assert.equal(f.messages.at(-2).section,'batches');
  }finally{f.restore();}
});

test('embedded frame messages enforce origin, sender and finite bounded heights',()=>{
  const f=fixture('#data-collection/config/directory');try{
    const receive=f.events.get('message'),message={type:'market-center:height',height:1234};
    receive({origin:'https://other.invalid',source:f.frame.contentWindow,data:message});assert.equal(f.frame.style.height,undefined);
    receive({origin:'http://localhost',source:{},data:message});assert.equal(f.frame.style.height,undefined);
    receive({origin:'http://localhost',source:f.frame.contentWindow,data:message});assert.equal(f.frame.style.height,'1234px');
    receive({origin:'http://localhost',source:f.frame.contentWindow,data:{...message,height:999999}});assert.equal(f.frame.style.height,'10000px');
    receive({origin:'http://localhost',source:f.frame.contentWindow,data:{...message,height:NaN}});assert.equal(f.frame.style.height,'10000px');
  }finally{f.restore();}
});

test('keyboard navigation uses roving focus and scoped routes without resetting drafts',()=>{
  const f=fixture();try{
    f.buttons[0].handlers.keydown({key:'ArrowRight',preventDefault(){}});assert.equal(f.buttons[1].focused,true);assert.deepEqual(f.control.getRoute(),{view:'config',section:'stocks'});
    assert.equal(f.buttons[1].attrs['aria-selected'],'true');assert.equal(f.buttons[1].tabIndex,0);
    const plans=f.subs.find(button=>button.dataset.collectionSection==='config/plans');plans.handlers.click();assert.equal(window.location.hash,'#data-collection/config/plans');
    assert.equal(f.history.at(-1).method,'push');assert.equal(f.control.select('tasks','unknown'),false);assert.equal(f.control.getRoute().section,'plans');
  }finally{f.restore();}
});

test('hidden workspace suspends visible-only refreshes and shared-frame activity',()=>{
  const f=fixture('#data-collection/tasks/intraday');try{
    f.hide();const before={...f.counts};f.control.refresh();assert.deepEqual(f.counts,before);assert.equal(f.messages.at(-1).visible,false);assert.equal(f.intradayOptions.isVisible(),false);
  }finally{f.restore();}
});


test('sources and stock library have separate sections with intraday polling suspended',()=>{
  const f=fixture();try{
    const initial=f.counts.intraday;
    f.control.select('sources');assert.deepEqual(f.control.getRoute(),{view:'config',section:'sources'});
    assert.equal(f.leaves.find(p=>p.dataset.collectionLeaf==='config/sources').hidden,false);
    assert.equal(f.intradayOptions.isVisible(),false);assert.equal(f.counts.intraday,initial);
    f.control.select('stocks');assert.deepEqual(f.control.getRoute(),{view:'config',section:'stocks'});
    assert.equal(f.leaves.find(p=>p.dataset.collectionLeaf==='config/sources').hidden,true);
    assert.equal(f.leaves.find(p=>p.dataset.collectionLeaf==='config/stocks').hidden,false);assert.equal(f.intradayOptions.isVisible(),false);
    f.control.select('charts');assert.equal(f.intradayOptions.isChartVisible(),true);
    assert.equal(f.panes.find(p=>p.dataset.collectionPane==='charts').hidden,false);
  }finally{f.restore();}
});

test('shared market center honors legacy deep links, origin checks and hidden polling',()=>{
  const f=fixture('#data-collection/market-center');try{
    assert.equal(f.frame.attrs.src,'/market-center/?embedded=1&section=registry');assert.equal(f.intradayOptions.isVisible(),false);assert.equal(f.counts.intraday,0);
    assert.equal(f.panes.find(p=>p.dataset.collectionPane==='config').hidden,false);assert.equal(f.messages.at(-1).visible,true);
    const receive=f.events.get('message');receive({origin:'https://other.example',source:f.frame.contentWindow,data:{type:'market-center:height',height:1234}});assert.equal(f.frame.style.height,undefined);
    receive({origin:'http://localhost',source:f.frame.contentWindow,data:{type:'market-center:height',height:1234}});assert.equal(f.frame.style.height,'1234px');
    f.control.select('daily');assert.equal(f.messages.at(-1).visible,false);assert.equal(window.location.hash,'#data-collection/tasks/daily');
    assert.equal(f.leaves.find(p=>p.dataset.collectionLeaf==='config/sources').hidden,true);
    window.location.hash='#data-collection/market-center';f.events.get('hashchange')();assert.equal(f.messages.at(-1).visible,true);assert.equal(f.intradayOptions.isVisible(),false);
  }finally{f.restore();}
});
