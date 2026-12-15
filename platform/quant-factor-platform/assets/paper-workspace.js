import {parsePaperHash,paperPages} from './view-route.js';

export function paperFrameRoute(page){
  if(['observe','replay'].includes(page))return {kind:'terminal',page,url:'/paper/?embedded=1&panel='+page};
  if(page==='data')return {kind:'data',page,url:'/paper/backtest-data/?embedded=1'};
  const mode={autosync:'auto',backtest:'history',step:'step'}[page];
  if(mode)return {kind:page,page,url:'/paper/backtest/?embedded=1&mode='+mode};
  const target={manual:'manualOrder',orders:'ordersPanel',virtual:'virtualControls'}[page];
  const deskPage=target?'monitor':page;
  return {kind:'desk',page:deskPage,target,url:'/paper/continuous/?embedded=1#'+deskPage};
}

// The platform owns navigation; the existing paper desk owns accounts and execution.
export function mountPaperWorkspace({root=document.querySelector('#paper-view'),host=window}={}){
  if(!root)return;
  const flow=root.querySelector('#paper-flow'),panel=root.querySelector('#paper-function');
  const frames=new Map(Object.entries({desk:'#paper-function-frame',terminal:'#paper-terminal-frame',autosync:'#paper-autosync-frame',backtest:'#paper-backtest-frame',step:'#paper-step-frame',data:'#paper-data-frame'}).map(([kind,selector])=>[kind,{element:root.querySelector(selector),loaded:false,lastHeight:0}]).filter(([,entry])=>entry.element));
  let activeKind=null,observationSource=null;
  function loadFrame(entry,url){
    entry.loaded=false;entry.url=url;entry.element.setAttribute('src',url);
  }
  function sync(){
    const page=parsePaperHash(host.location.hash);if(!page||!root.classList.contains('active'))return;
    if(root.dataset.page!==page)root.closest?.('.workspace')?.scrollTo(0,0);
    flow.hidden=page!=='flow';panel.hidden=page==='flow';root.dataset.page=page;
    if(page!=='observe')observationSource=null;
    if(page==='flow')return;
    const route=paperFrameRoute(page),entry=frames.get(route.kind);if(!entry)return;activeKind=route.kind;
    for(const [kind,item] of frames)item.element.hidden=kind!==activeKind;
    const source=page==='observe'?observationSource:null;
    if(!entry.element.getAttribute('src'))loadFrame(entry,route.url+(source?'&source='+source:''));
    else if(entry.loaded){entry.element.contentWindow?.postMessage({type:'paper-workspace:navigate',page:route.page,target:route.target,...(source?{source}:{})},host.location.origin);observationSource=null;}
  }
  function message(event){
    if(event.origin!==host.location.origin)return;
    const match=[...frames].find(([,entry])=>event.source===entry.element.contentWindow);if(!match)return;
    const [kind,entry]=match,frame=entry.element;
    const data=event.data;
    if(data?.type==='paper-workspace:height'&&typeof data.height==='number'&&Number.isFinite(data.height)){
      const height=Math.max(420,Math.min(30000,Math.ceil(data.height)+4));
      if(height!==entry.lastHeight){entry.lastHeight=height;frame.style.height=height+'px';}return;
    }
    if(data?.type!=='paper-workspace:route'||!entry.loaded||kind!==activeKind||!root.classList.contains('active')||parsePaperHash(host.location.hash)==='flow'||!['flow',...paperPages].includes(data.page))return;
    if(data.source!==undefined){if(data.page!=='observe'||data.source!=='strategy-collection')return;observationSource=data.source;}
    if(data.accountId!==undefined){
      if(data.page!=='autosync'||typeof data.accountId!=='string'||!/^[a-f0-9-]{36}$/.test(data.accountId))return;
      const target=frames.get('autosync');if(!target)return;loadFrame(target,paperFrameRoute('autosync').url+'&autoAccount='+encodeURIComponent(data.accountId));
    }
    const hash=data.page==='flow'?'#paper':'#paper/'+data.page;
    if(host.location.hash!==hash){host.location.hash=hash;host.scrollTo?.({top:0,behavior:'instant'});}
    else if(observationSource)sync();
  }
  for(const [kind,entry] of frames){
    entry.onLoad=()=>{
      // A legacy link or redirect can replace the child with the whole platform.
      // Restore the feature before it can be reused, and let the active route exit.
      let url;
      try{url=new URL(entry.element.contentWindow.location.href);}catch{}
      if(url?.origin===host.location.origin&&['/','/index.html'].includes(url.pathname)){
        if(entry.url)loadFrame(entry,entry.url);
        if(kind===activeKind&&root.classList.contains('active')&&parsePaperHash(host.location.hash)!=='flow'){
          if(parsePaperHash(url.hash))host.location.hash=url.hash;
          else host.location.href=url.href;
        }
        return;
      }
      entry.loaded=true;sync();
    };
    entry.element.addEventListener('load',entry.onLoad);
  }
  const tip=root.querySelector('#paper-flow-tooltip'),tipListeners=[];
  const hideTip=()=>{if(tip)tip.hidden=true;};
  const escapeTip=event=>{if(event.key==='Escape')hideTip();};
  for(const node of root.querySelectorAll?.('[data-description]')||[]){
    const show=()=>{if(!tip)return;tip.textContent=node.dataset.description;tip.hidden=false;node.setAttribute('aria-describedby',tip.id);const box=node.getBoundingClientRect(),size=tip.getBoundingClientRect();tip.style.left=Math.max(12,Math.min(box.left,host.innerWidth-size.width-12))+'px';tip.style.top=(box.bottom+size.height+12<host.innerHeight?box.bottom+8:Math.max(12,box.top-size.height-8))+'px';};
    for(const [event,handler]of [['pointerenter',show],['focus',show],['pointerleave',hideTip],['blur',hideTip],['click',hideTip]]){node.addEventListener(event,handler);tipListeners.push(()=>node.removeEventListener(event,handler));}
  }
  host.addEventListener('scroll',hideTip,true);host.addEventListener('hashchange',hideTip);
  host.addEventListener('keydown',escapeTip);
  host.addEventListener('hashchange',sync);host.addEventListener('platform:viewchange',sync);host.addEventListener('message',message);sync();
  return {sync,dispose(){for(const entry of frames.values())entry.element.removeEventListener('load',entry.onLoad);tipListeners.forEach(fn=>fn());host.removeEventListener('keydown',escapeTip);host.removeEventListener('scroll',hideTip,true);host.removeEventListener('hashchange',hideTip);host.removeEventListener('hashchange',sync);host.removeEventListener('platform:viewchange',sync);host.removeEventListener('message',message);}};
}
