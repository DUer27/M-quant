// Keep legacy manual orders, main accounts and research views independent from automation.
(() => {
  const layout=document.getElementById('paperLayout');
  const root=document.getElementById('strategyWorkflow');
  const bar=document.getElementById('strategyBar');
  const toggle=document.getElementById('strategySwitch');
  const pages=new Set(['screen','setup','execution','plan','monitor','activity']);
  let main=false;
  try{main=sessionStorage.getItem('mquant.paper.workspace')==='main';}catch{}
  function chooseMain(value){
    main=value;
    try{sessionStorage.setItem('mquant.paper.workspace',value?'main':'auto');}catch{}
  }
  for(const id of ['workspaceNew','deskReset','deskOpenList']){
    document.getElementById(id)?.addEventListener('click',()=>chooseMain(true),true);
  }
  function display(){
    const page=layout.dataset.page, enabled=pages.has(page);
    if(['accounts','tools','review'].includes(page))chooseMain(true);
    bar.hidden=!enabled;
    const show=enabled&&!main;
    layout.dataset.dynamic=String(show);
    root.hidden=!show;
    if(show&&root.dataset.page!==page)root.dataset.page=page;
    toggle.textContent=main?'返回自动模拟交易':'主账户工作台';
    toggle.setAttribute('aria-pressed',String(main));
    bar.querySelector('h1').textContent=main?'主账户工作台':'自动模拟交易';
  }
  toggle.addEventListener('click',()=>{
    chooseMain(!main);display();
    if(main)document.getElementById('workspaceReload')?.click();
  });
  root.addEventListener('workflow-route',event=>{
    if(pages.has(event.detail))document.querySelector('#workspaceFlow [data-page-link="'+event.detail+'"]')?.click();
  });
  window.addEventListener('message',event=>{
    if(event.origin!==location.origin||event.source!==window.parent||event.data?.type!=='paper-workspace:navigate')return;
    if(event.data.target||!pages.has(event.data.page))main=true;
    else if(returning)main=false;
    returning=false;
    display();
  });
  let returning=false;
  if(window.parent!==window && document.documentElement.dataset.embedded==='true'){
    try{
      window.parent.addEventListener('hashchange',()=>{
        if(!window.parent.location.hash.startsWith('#paper/')){returning=true;main=false;}
      });
    }catch{ /* A cross-origin frame has no platform navigation access. */ }
  }
  new MutationObserver(display).observe(layout,{attributes:true,attributeFilter:['data-page']});
  display();
})();
