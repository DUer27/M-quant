import {mountFinancialReports} from './financial-reports.js';
import {mountWarehouse} from './warehouse.js';
import { mountCollectionSharing } from './collection-sharing.js';
import { mountMarketDataPanel } from './market-data.js';
import { mountIntradayTrial } from './intraday-trial.js';
import { mountStockLibrary } from './stock-library.js';
import { mountSourceRefresh } from './source-refresh.js';
import { mountPaperSidebar } from './paper-sidebar.js';
import { mountSourceCatalog } from './source-catalog.js';
import { mountHistoryData } from './history-data.js';
import { parseCollectionRoute } from './view-route.js';
import { collectionSections,legacyCollectionRoutes } from './collection-model.js';
import { mountCollectionExpansion } from './collection-expansion.js';
import { mountCollectionWorkspace } from './collection-workspace.js';

export function mountDataCollectionCenter({mountDaily=mountMarketDataPanel,mountIntraday=mountIntradayTrial,mountWorkspace=mountCollectionWorkspace}={}){
  const root=document.querySelector('#data-collection-view');if(!root)return;
  const buttons=[...root.querySelectorAll('[data-collection-target]')],panes=[...root.querySelectorAll('[data-collection-pane]')];
  const subButtons=[...root.querySelectorAll('[data-collection-section]')],leaves=[...root.querySelectorAll('[data-collection-leaf]')];
  const frame=root.querySelector('#collection-market-center-frame');
  const sourcePanel=root.querySelector('#collection-source-controls');
  let sourceControl,manualVisible=false;
  let route=parseCollectionRoute(window.location?.hash)||{view:'overview',section:'overview'};
  const visible=()=>!document.hidden&&root.classList.contains('active');
  const at=(view,...sections)=>visible()&&route.view===view&&(!sections.length||sections.includes(route.section));
  const researchVisible=()=>!document.hidden&&!!document.querySelector('#strategy-library-view')?.classList?.contains('active');
  const finance=mountFinancialReports(root.querySelector('#collection-leaf-tasks-finance'),()=>at('tasks','finance'));
  const warehouse=mountWarehouse(root.querySelector('#collection-leaf-assets-warehouse'),()=>at('assets','warehouse'));
  const sharing=mountCollectionSharing({root:root.querySelector('#collection-sharing-module'),isVisible:()=>at('sharing')});
  const dailyVisible=()=>at('tasks','daily')||at('config','plans')||researchVisible();
  const workspace=mountWorkspace({root,isVisible:visible,readDaily:()=>at('config','stocks')||at('assets','publication')||at('quality','daily'),readOverview:()=>at('overview')});
  const daily=mountDaily({isVisible:dailyVisible,onAllMarketStatus:status=>workspace?.acceptDaily(status)});
  const stocks=mountStockLibrary({isVisible:()=>at('config','stocks','plans')||at('tasks','history')||at('quality','gaps')});
  const sources=mountSourceCatalog({isVisible:()=>at('config','sources')||at('tasks','manual')});
  const manual=()=>at('tasks','manual');
  const tdxHistory=mountPaperSidebar({isVisible:manual});
  const history=mountHistoryData({isVisible:()=>at('assets','inventory')||at('tasks','history')||at('config','plans')});
  const intraday=mountIntraday({isVisible:()=>at('tasks','intraday','history','records')||at('config','plans')||at('quality','minute','validation')||at('charts','charts'),isChartVisible:()=>at('charts','charts'),isQualityVisible:()=>at('quality','minute','validation')});
  const expansion=mountCollectionExpansion({root:root.querySelector('#collection-expansion'),isVisible:()=>at('overview'),onStatus:status=>workspace?.acceptDaily(status),onOpen:()=>jump('tasks','daily')});
  const centerModes={'config/directory':'registry','tasks/intraday':'collector','tasks/records':'batches','assets/publication':'consumers','charts/quotes':'quotes'};
  function syncFrame(){
    if(!frame)return;
    const mode=centerModes[route.view+'/'+route.section],host=mode&&root.querySelector(`[data-center-host="${mode}"]`),active=!!(visible()&&host);
    if(active){
      if(frame.parentElement!==host)host.append(frame);
      if(!frame.getAttribute('src'))frame.setAttribute('src','/market-center/?embedded=1&section='+mode);
      frame.contentWindow?.postMessage({type:'market-center:section',section:mode},window.location.origin);
    }
    frame.contentWindow?.postMessage({type:'market-center:visibility',visible:active},window.location.origin);
  }
  function refresh(){
    syncFrame();
    sharing?.sync();
    warehouse?.sync();
    finance?.sync();
    if(sourcePanel&&manual()&&!manualVisible){
      tdxHistory?.refresh();
      if(sourceControl)sourceControl.initialize();
      else sourceControl=mountSourceRefresh({root:sourcePanel,isVisible:manual,probeBlocker:sources?.probeBlocker});
    }
    manualVisible=manual();
    if(researchVisible()&&!visible()){daily?.refresh();return;}if(!visible())return;
    workspace?.refresh();if(at('overview'))expansion?.refresh();if(dailyVisible())daily?.refresh();
    if(at('config','stocks','plans')||at('tasks','history')||at('quality','gaps'))stocks?.refresh();
    if(at('config','sources')||at('tasks','manual'))sources?.refresh();
    if(at('assets','inventory')||at('tasks','history')||at('config','plans'))history?.refresh();
    if(at('tasks','intraday','history','records')||at('config','plans')||at('quality','minute','validation')||at('charts','charts'))intraday?.refresh();
  }
  function select(view,section,{historyMode='replace'}={}){
    if(legacyCollectionRoutes[view])({view,section}=legacyCollectionRoutes[view]);
    if(!collectionSections[view])return false;section=section||collectionSections[view][0];if(!collectionSections[view].includes(section))return false;
    route={view,section};
    for(const button of buttons){const active=button.dataset.collectionTarget===view;button.classList.toggle('active',active);button.setAttribute('aria-selected',String(active));button.tabIndex=active?0:-1;}
    for(const pane of panes)pane.hidden=pane.dataset.collectionPane!==view;
    for(const leaf of leaves)leaf.hidden=leaf.dataset.collectionLeaf!==view+'/'+section;
    for(const button of subButtons){const active=button.dataset.collectionSection===view+'/'+section;button.classList.toggle('active',active);button.setAttribute('aria-selected',String(active));button.tabIndex=active?0:-1;}
    const hash=view==='overview'?'#data-collection':'#data-collection/'+view+'/'+section;
    if(visible()&&window.history&&window.location?.hash!==hash){const method=historyMode==='push'?'pushState':'replaceState';window.history[method]?.(null,'',hash);}
    refresh();return true;
  }
  function wireTabs(items,onSelect){for(const [index,button]of items.entries()){
    button.addEventListener('click',()=>onSelect(button));
    button.addEventListener('keydown',event=>{let next;if(event.key==='ArrowRight')next=(index+1)%items.length;if(event.key==='ArrowLeft')next=(index+items.length-1)%items.length;if(event.key==='Home')next=0;if(event.key==='End')next=items.length-1;if(next===undefined)return;event.preventDefault();items[next].focus();onSelect(items[next]);});
  }}
  wireTabs(buttons,button=>select(button.dataset.collectionTarget,null,{historyMode:'push'}));
  for(const view of Object.keys(collectionSections))wireTabs(subButtons.filter(button=>button.dataset.collectionSection.startsWith(view+'/')),button=>{const [module,section]=button.dataset.collectionSection.split('/');select(module,section,{historyMode:'push'});});
  function jump(view,section){
    if(!select(view,section,{historyMode:'push'}))return;
    const target=subButtons.find(b=>b.dataset.collectionSection===view+'/'+section);
    target?.focus({preventScroll:true});
    if(root.getBoundingClientRect?.().top<0)root.scrollIntoView?.({block:'start'});
  }
  for(const button of root.querySelectorAll('[data-collection-jump]'))button.addEventListener('click',event=>{
    if(button.href&&(event.ctrlKey||event.metaKey||event.shiftKey||event.altKey))return;
    event.preventDefault();
    jump(...button.dataset.collectionJump.split('/'));
  });
  function openRoute(){const next=parseCollectionRoute(window.location?.hash);if(next)select(next.view,next.section);else if(window.location?.hash==='#data-collection')select('overview','overview');else refresh();}
  window.addEventListener('platform:viewchange',openRoute);window.addEventListener('hashchange',openRoute);
  window.addEventListener('collection:stock',event=>{const code=event.detail?.code;if(!/^\d{6}$/.test(code||''))return;jump('assets','inventory');history?.filterByCode?.(code);});
  if(frame)window.addEventListener('message',event=>{if(event.origin!==window.location.origin||event.source!==frame.contentWindow)return;if(event.data?.type==='market-center:ready')syncFrame();if(event.data?.type==='market-center:height'&&Number.isFinite(event.data.height))frame.style.height=Math.max(220,Math.min(10000,event.data.height))+'px';});
  document.addEventListener('visibilitychange',refresh);select(route.view,route.section);return{select,refresh,getRoute:()=>({...route})};
}
