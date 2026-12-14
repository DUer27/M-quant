import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source=readFileSync(new URL('../paper-terminal/assets/js/platform-embed.js',import.meta.url),'utf8');
function fixture({embedded=true,standalone=false,terminal=false}={}){
  const events=new Map(),windowEvents=new Map(),messages=[],selectedSources=[],sourceControl={value:'sina'},origin='http://localhost';
  const location=new URL('/paper/?panel=observe',origin),parent={location:{href:origin+'/#paper/observe'},postMessage:(value,target)=>messages.push({value:JSON.parse(JSON.stringify(value)),target})};
  const body={children:[],prepend(node){this.children.unshift(node);}},nav={setAttribute(){},getBoundingClientRect:()=>({height:40})};
  const document={documentElement:{dataset:embedded?{embedded:'true'}:{}},body,readyState:'complete',
    getElementById:id=>terminal?({paperApp:{},marketSource:sourceControl,modeObserve:{getAttribute:()=> 'true',addEventListener(){}},modeReplay:{addEventListener(){}}}[id]||null):null,createElement:()=>nav,querySelector:()=>null,
    addEventListener:(name,fn,capture)=>events.set(name,{fn,capture})};
  const window={parent,addEventListener:(name,fn)=>windowEvents.set(name,fn)};if(standalone)window.parent=window;
  runInNewContext(source,{window,document,location,URL,URLSearchParams,selectPaperSource:value=>{sourceControl.value=value;selectedSources.push(value);},ResizeObserver:class{observe(){}},requestAnimationFrame:()=>1});
  function click(href,options={}){
    const a={href:new URL(href,location).href,target:options.target||'',getAttribute:name=>name==='href'?href:null,hasAttribute:name=>name==='download'&&!!options.download};
    const event={button:0,target:{closest:()=>a},preventDefault(){this.defaultPrevented=true;},stopPropagation(){this.stopped=true;},...options};
    events.get('click')?.fn(event);return event;
  }
  return {document,parent,messages,events,windowEvents,selectedSources,click,nav};
}

test('an embedded legacy page without its query flag still routes returns and platform deep links through the parent',()=>{
  const f=fixture({embedded:false});assert.equal(f.document.documentElement.dataset.embedded,'true');assert.equal(f.events.get('click').capture,true);
  for(const [href,page]of [['/#paper','flow'],['/#paper/replay','replay'],['/index.html#paper/setup','setup'],['/#paper/flow','flow'],['/paper/?panel=replay','replay'],['/paper/continuous/#plan','plan'],['/paper/backtest-data','data'],['/paper/backtest?mode=step','step']]){
    const event=f.click(href);assert.equal(event.defaultPrevented,true,href);assert.equal(event.stopped,true);
    assert.deepEqual(f.messages.at(-1),{value:{type:'paper-workspace:route',page},target:'http://localhost'});
  }
  assert.match(f.nav.innerHTML,/target="_top"/);
});

test('platform exits and links to explicit historical accounts cannot load the platform into the child',()=>{
  const f=fixture();
  for(const href of ['/#data-collection/market-center','/index.html#data-backtest','/#paper/unknown','/paper/backtest/?mode=history&account=saved','/paper/backtest/?mode=step&stepAccount=saved']){
    assert.equal(f.click(href).defaultPrevented,true);assert.equal(f.parent.location.href,'http://localhost'+href);
  }
  assert.equal(f.messages.length,0);
  const id='12345678-1234-1234-1234-123456789abc';f.click('/paper/backtest/?mode=auto&autoAccount='+id);
  assert.deepEqual(f.messages.at(-1).value,{type:'paper-workspace:route',page:'autosync',accountId:id});
});

test('standalone navigation, downloads, new tabs, modified clicks and local anchors keep native behavior',()=>{
  const f=fixture();
  for(const [href,options]of [['/#paper',{ctrlKey:true}],['/#paper',{metaKey:true}],['/#paper',{shiftKey:true}],['/#paper',{button:1}],['/#paper',{target:'_blank'}],['/#paper',{download:true}],['/#paper',{defaultPrevented:true}],['https://example.com/#paper',{}],['#details',{}]]){
    const event=f.click(href,options);assert.equal(!!event.defaultPrevented,!!options.defaultPrevented,href+' '+JSON.stringify(options));
  }
  assert.equal(f.messages.length,0);assert.equal(f.parent.location.href,'http://localhost/#paper/observe');
  const standalone=fixture({standalone:true});assert.equal(standalone.events.size,0);
  assert.equal(standalone.document.body.children.length,1);assert.match(standalone.nav.innerHTML,/paper-return-button.*返回模拟盘逻辑链/);
});

test('only a trusted parent can select the linked strategy source and repeated navigation preserves the loaded feed',()=>{
  const f=fixture({terminal:true}),navigate=f.windowEvents.get('message'),data={type:'paper-workspace:navigate',page:'observe',source:'strategy-collection'};
  navigate({origin:'https://example.com',source:f.parent,data});navigate({origin:'http://localhost',source:{},data});assert.equal(f.selectedSources.length,0);
  navigate({origin:'http://localhost',source:f.parent,data:{...data,source:'tdx'}});assert.equal(f.selectedSources.length,0);
  navigate({origin:'http://localhost',source:f.parent,data});navigate({origin:'http://localhost',source:f.parent,data});assert.deepEqual(f.selectedSources,['strategy-collection']);
});
