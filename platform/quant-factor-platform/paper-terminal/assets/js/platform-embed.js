/* UI-only bridge for existing observation and historical simulation pages. */
(()=>{
  const embedded=window.parent!==window;
  // A legacy link may omit the query flag while still running inside a frame.
  if(embedded)document.documentElement.dataset.embedded='true';
  const query=new URLSearchParams(location.search),terminal=!!document.getElementById('paperApp');
  const pages=['flow','screen','setup','execution','plan','monitor','review','accounts','tools','manual','orders','virtual','observe','replay','data','autosync','backtest','step'];
  const paperPage=hash=>hash==='#paper'?'flow':/^#paper\/([a-z]+)$/.exec(hash)?.[1];
  let page=terminal?(query.get('panel')==='replay'?'replay':'observe'):location.pathname.includes('backtest-data')?'data':({auto:'autosync',history:'backtest',step:'step'}[query.get('mode')]||'autosync');
  const post=value=>window.parent.postMessage(value,location.origin);
  function selectTerminal(next){
    if(!terminal||!['observe','replay'].includes(next))return;
    const control=document.getElementById(next==='replay'?'modeReplay':'modeObserve');
    if(control?.getAttribute('aria-pressed')!=='true')control?.click();
    page=next;
  }
  const nav=document.createElement('nav');nav.className='platform-paper-back';nav.setAttribute('aria-label','模拟盘导航');nav.innerHTML='<a class="paper-return-button" href="/#paper" target="_top">← 返回模拟盘逻辑链</a><span>模拟盘 / '+(terminal?'行情与历史模拟':page==='data'?'回测同步数据':'回测联动')+'</span>';
  document.body.prepend(nav);
  if(!embedded)return;
  document.addEventListener('click',event=>{
    const a=event.target.closest?.('a[href]');if(!a||event.defaultPrevented||event.button>0||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey||a.hasAttribute('download')||a.getAttribute('href')?.startsWith('#')||(a.target&&!['_self','_top','_parent'].includes(a.target)))return;
    const url=new URL(a.href,location.href);if(url.origin!==location.origin)return;
    const platform=['/','/index.html'].includes(url.pathname),path=url.pathname.replace(/\/$/,'');
    let next=platform?paperPage(url.hash):null;
    if(path==='/paper/backtest-data')next='data';
    if(path==='/paper/backtest'&&!url.searchParams.has('account')&&!url.searchParams.has('stepAccount'))next=({auto:'autosync',history:'backtest',step:'step'}[url.searchParams.get('mode')]||'autosync');
    if(path==='/paper'||path==='/paper/index.html')next=url.searchParams.get('panel')==='replay'?'replay':'observe';
    if(path==='/paper/continuous')next=url.hash.slice(1)||'flow';
    if(pages.includes(next)){event.preventDefault();event.stopPropagation();post({type:'paper-workspace:route',page:next,...(next==='autosync'&&url.searchParams.has('autoAccount')?{accountId:url.searchParams.get('autoAccount')}:{})});}
    else if(platform||path==='/paper/backtest'||path==='/paper/continuous'){event.preventDefault();event.stopPropagation();window.parent.location.href=url.href;}
  },true);
  window.addEventListener('message',event=>{
    if(event.origin!==location.origin||event.source!==window.parent||event.data?.type!=='paper-workspace:navigate')return;
    if(terminal){selectTerminal(event.data.page);if(event.data.page==='observe'&&event.data.source==='strategy-collection'&&document.getElementById('marketSource')?.value!=='strategy-collection'&&typeof selectPaperSource==='function')selectPaperSource('strategy-collection');}
  });
  function initialize(){if(terminal&&page==='replay')selectTerminal('replay');}
  if(terminal)for(const [id,next]of [['modeObserve','observe'],['modeReplay','replay']])document.getElementById(id)?.addEventListener('click',()=>{page=next;post({type:'paper-workspace:route',page});});
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',initialize);else initialize();
  let frame=null;
  function measure(){frame=null;const content=document.getElementById('paperApp')||document.querySelector('main');post({type:'paper-workspace:height',height:Math.ceil(nav.getBoundingClientRect().height+(content?.getBoundingClientRect().height||500)+30)});}
  function schedule(){if(frame===null)frame=requestAnimationFrame(measure);}
  new ResizeObserver(schedule).observe(document.body);window.addEventListener('resize',schedule);document.addEventListener('toggle',schedule,true);schedule();
})();
