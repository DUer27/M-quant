/* UI-only bridge for existing observation and historical simulation pages. */
(()=>{
  if(document.documentElement.dataset.embedded!=='true'||window.parent===window)return;
  const query=new URLSearchParams(location.search),terminal=!!document.getElementById('paperApp');
  let page=terminal?(query.get('panel')==='replay'?'replay':'observe'):location.pathname.includes('backtest-data')?'data':({auto:'autosync',history:'backtest',step:'step'}[query.get('mode')]||'autosync');
  const post=value=>window.parent.postMessage(value,location.origin);
  function selectTerminal(next){
    if(!terminal||!['observe','replay'].includes(next))return;
    const control=document.getElementById(next==='replay'?'modeReplay':'modeObserve');
    if(control?.getAttribute('aria-pressed')!=='true')control?.click();
    page=next;
  }
  const nav=document.createElement('nav');nav.className='platform-paper-back';nav.setAttribute('aria-label','模拟盘导航');nav.innerHTML='<a href="/#paper">← 返回模拟盘逻辑链</a>';
  document.body.prepend(nav);
  document.addEventListener('click',event=>{
    const a=event.target.closest('a[href]');if(!a||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;
    const url=new URL(a.href,location.href);if(url.origin!==location.origin)return;
    let next=url.hash==='#paper'?'flow':null;
    if(url.pathname==='/paper/backtest-data/')next='data';
    if(url.pathname==='/paper/backtest/'&&!url.searchParams.has('account'))next=({auto:'autosync',history:'backtest',step:'step'}[url.searchParams.get('mode')]||'autosync');
    if(url.pathname==='/paper/'||url.pathname==='/paper/index.html')next='observe';
    if(url.pathname==='/paper/continuous/')next='flow';
    if(next){event.preventDefault();post({type:'paper-workspace:route',page:next,...(next==='autosync'&&url.searchParams.has('autoAccount')?{accountId:url.searchParams.get('autoAccount')}:{})});}
    else if(url.pathname==='/'&&!url.hash.startsWith('#paper')){event.preventDefault();window.parent.location.href=url.href;}
  });
  window.addEventListener('message',event=>{
    if(event.origin!==location.origin||event.source!==window.parent||event.data?.type!=='paper-workspace:navigate')return;
    if(terminal)selectTerminal(event.data.page);
  });
  function initialize(){if(terminal&&page==='replay')selectTerminal('replay');}
  if(terminal)for(const [id,next]of [['modeObserve','observe'],['modeReplay','replay']])document.getElementById(id)?.addEventListener('click',()=>{page=next;post({type:'paper-workspace:route',page});});
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',initialize);else initialize();
  let frame=null;
  function measure(){frame=null;const content=document.getElementById('paperApp')||document.querySelector('main');post({type:'paper-workspace:height',height:Math.ceil(nav.getBoundingClientRect().height+(content?.getBoundingClientRect().height||500)+30)});}
  function schedule(){if(frame===null)frame=requestAnimationFrame(measure);}
  new ResizeObserver(schedule).observe(document.body);window.addEventListener('resize',schedule);document.addEventListener('toggle',schedule,true);schedule();
})();
