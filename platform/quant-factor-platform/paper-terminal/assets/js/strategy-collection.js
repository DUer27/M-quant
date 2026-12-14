// Shared acquisition follows the saved strategy account, independently of trading.
const strategyCollectionUI={binding:null,reading:false,busy:false,error:null};
function renderStrategyCollectionSource(){
  const active=bridge.source==='strategy-collection',app=document.getElementById('paperApp'),box=document.getElementById('strategyCollectionControls');
  box.hidden=!active;app.dataset.strategySource=String(active);
  const binding=strategyCollectionUI.binding,feed=CFG?.meta?.strategyCollection;
  app.dataset.strategyWaiting=String(active&&(!!strategyCollectionUI.error||!binding?.ready||CFG?.meta?.mode!=='strategy-collection'||feed?.poolRevision!==binding.poolRevision));
  if(!active)return;
  document.getElementById('strategyCollectionTitle').textContent=(binding?.accountName||binding?.strategyId||'策略股票池')+' · '+(binding?.targetCount||0)+'只';
  const coverage=feed && binding && feed.poolRevision===binding.poolRevision ? CFG.meta.coverage : null;
  const schedule=!binding?.enabled?'开启后，报价与分钟按此策略名单采集。':binding.collector?.automaticEnabled?
    binding.collector.nextSessionAt?'下次自动采集 '+new Date(binding.collector.nextSessionAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})+'；名单变动下一轮生效。':'按采集中心原计划运行，名单变动下一轮生效。':'采集中心自动计划未运行，可前往采集状态核对。';
  document.getElementById('strategyCollectionStatus').textContent=!binding?'正在核对策略账户…':binding.reason||
    (binding.enabled?'已跟随策略股票池':'尚未开启自动跟随')+(coverage?' · 日K '+coverage.daily+'/'+coverage.total+' · 分钟 '+coverage.minutes+'/'+coverage.total+' · 时效合格 '+coverage.freshMinutes+'只':' · 等待缓存')+'。'+schedule;
  if(strategyCollectionUI.error)document.getElementById('strategyCollectionStatus').textContent=strategyCollectionUI.error;
  const button=document.getElementById('strategyCollectionToggle');button.textContent=binding?.enabled?'停止跟随，恢复手选池':'开启按策略采集';button.disabled=strategyCollectionUI.busy||!binding||!binding.enabled&&!binding.ready;
}
async function readStrategyCollection({chooseDefault=false}={}){
  if(strategyCollectionUI.reading)return;strategyCollectionUI.reading=true;
  const generation=bridge.generation;
  try{
    const response=await fetch('/paper/api/strategy-collection/status',{cache:'no-store',signal:AbortSignal.timeout(10000)});paperAuthResponse(response);const value=await response.json();if(!response.ok)throw Error(value.error||'策略采集状态不可读');
    const changed=strategyCollectionUI.binding?.poolRevision!==value.poolRevision;strategyCollectionUI.binding=value;strategyCollectionUI.error=null;
    if(chooseDefault&&generation===bridge.generation&&value.ready&&!new URLSearchParams(location.search).has('source')&&bridge.source==='a-share-unified'&&paperUX.intent==='observe')selectPaperSource('strategy-collection');
    else if(changed&&bridge.source==='strategy-collection'){bridge.generation++;bootState.error=null;refreshSaved();sourceRefreshControl?.initialize();}
  }catch(error){strategyCollectionUI.error=error.message;}
  finally{strategyCollectionUI.reading=false;renderStrategyCollectionSource();}
}
function bindStrategyCollection(){
  document.getElementById('strategyCollectionToggle').addEventListener('click',async()=>{
    if(strategyCollectionUI.busy||!strategyCollectionUI.binding)return;
    strategyCollectionUI.busy=true;renderStrategyCollectionSource();
    try{
      const binding=strategyCollectionUI.binding,response=await fetch('/paper/api/strategy-collection/settings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled:!binding.enabled,expected_account_id:binding.accountId,expected_strategy_pool:binding.poolRevision})});
      paperAuthResponse(response);const value=await response.json();if(!response.ok)throw Error(value.error||'策略采集设置失败');
      strategyCollectionUI.binding=value;strategyCollectionUI.error=null;await sourceRefreshControl?.initialize();await readStrategyCollection();await refreshSaved();
    }catch(error){strategyCollectionUI.error=error.message;}
    finally{strategyCollectionUI.busy=false;renderStrategyCollectionSource();}
  });
  document.getElementById('marketSource').addEventListener('change',()=>{renderStrategyCollectionSource();if(bridge.source==='strategy-collection')readStrategyCollection();});
  readStrategyCollection({chooseDefault:true});
  setInterval(()=>{if(!document.hidden&&(window.parent===window||window.frameElement?.getClientRects().length))readStrategyCollection();},10000);
}
