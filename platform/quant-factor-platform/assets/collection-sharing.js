import {collectionCount as count} from './collection-model.js';

const scopes=['factor-activity','return-mapping'];
const titles={'factor-activity':'因子活性','return-mapping':'收益映射'};
const paperUrl='/paper/api/daily-universe?limit=1';
const researchUrl=scope=>'/research-data-api/status?scope='+scope+'&source=published';
const clock=()=>new Date().toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
const short=value=>value?.slice(0,12)||'—';
const validDate=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&
  Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
function node(tag,text){
  const el=document.createElement(tag);
  el.textContent=text;
  return el;
}
async function request(url,body){
  const options={cache:'no-store',signal:AbortSignal.timeout(30000)};
  if(body)Object.assign(options,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const response=await fetch(url,options);
  if(response.status===401)throw Error('登录已过期，请重新登录');
  const result=await response.json();
  if(!response.ok)throw Error(result.error||result.message||'读取失败，请重试');
  return result;
}

export function researchAvailability(scope,value){
  if(!scopes.includes(scope)||value?.scope!==scope||value.source!=='published')throw Error('研究来源不匹配');
  const provider=value.providers?.find(item=>item.id==='published');
  const {publication:p,ready,job}=value;
  if(ready&&(ready.source!=='published'||ready.scope!==scope||ready.adjustment!=='qfq'||!ready.snapshotId))throw Error('研究快照身份不匹配');
  if(job&&(job.scope!==scope||job.source!=='published'))throw Error('研究任务身份不匹配');
  const matched=p?.scope===scope&&p.source==='published'&&validDate(p.lastDate)&&Number.isSafeInteger(p.coverage?.requested)&&p.coverage.requested>0&&
    p.coverage.completed===p.coverage.requested&&p.assets===p.coverage.requested&&
    Array.isArray(p.missingCodes)&&!p.missingCodes.length&&Array.isArray(p.extraCodes)&&!p.extraCodes.length;
  const available=provider?.available===true&&matched;
  const running=job?.state==='running';
  return {allowed:available&&!running,running,reason:available?'':provider?.reason||'发布范围与研究股票池未匹配'};
}

export async function createPublishedSnapshot(scope,read=request){
  if(!scopes.includes(scope))throw Error('研究范围无效');
  const config=await read('/'+scope+'-api/config');
  if(!Number.isSafeInteger(config.revision)||config.revision<0||!(/^[a-f0-9]{64}$/).test(config.configHash))throw Error('缺少已保存的参数版本');
  const status=await read(researchUrl(scope));
  const check=researchAvailability(scope,status);
  if(!check.allowed)throw Error(check.reason||'该研究已有生成任务');
  const result=await read('/research-data-api/refresh',{scope,source:'published',revision:config.revision,configHash:config.configHash});
  researchAvailability(scope,result);
  if(!result.job?.jobId)throw Error('未取得研究任务回执');
  return result;
}

export function samePublication(p,b){
  return Boolean(p?.runId&&validDate(p.target)&&Number.isSafeInteger(p.stocks)&&p.stocks>0&&
    Number.isSafeInteger(p.totalStocks)&&p.totalStocks>=p.stocks&&p.runId===b?.runId&&p.target===b.target&&
    p.totalStocks===b.published&&p.stocks===b.latestVerified);
}

export function mappingSnapshot(value){
  const {ready,job}=value||{};
  const matches=item=>item?.scope==='return-mapping'&&item.source==='sina';
  if(!matches(value)||(job&&!matches(job)))throw Error('收益映射来源不匹配');
  if(!ready)return null;
  if(!matches(ready)||ready.adjustment!=='qfq'||!ready.snapshotId||!validDate(ready.lastDate)||
    !Number.isSafeInteger(ready.assets)||ready.assets<=0||ready.assets!==ready.coverage?.requested||
    ready.assets!==ready.coverage.completed||ready.coverage.failed!==0||!Number.isSafeInteger(ready.rows)||ready.rows<ready.assets)
    throw Error('收益映射快照覆盖或复权口径异常');
  return ready;
}

export function archiveLabel(snapshot,publication){
  if(!snapshot)return '尚未保存回测档案';
  const id=snapshot.publicationRunId;
  const status=!id||!publication?.runId?'批次待核对':id===publication.runId?'当前批次':'历史批次';
  return '最近档案 '+snapshot.period.start+' 至 '+snapshot.period.end+' · '+short(snapshot.snapshotId)+
    ' · '+status+' '+short(id);
}

export function publishedSymbol(feed,code){
  const item=feed?.symbols?.find(row=>row.code===code),receipt=item?.provenance?.dailyCollection;
  const pub=feed?.meta?.publication;
  if(feed?.meta?.mode!=='a-share-unified'||item?.provenance?.adjust!=='none'||!pub?.runId||
     !validDate(pub.target)||!receipt?.runId||!validDate(receipt.checkedThrough)||!Array.isArray(item.day)||!item.day.length)throw Error('没有对应的已发布日K回执');
  let previous='';
  for(const row of item.day.slice(-5)){
    if(!validDate(row?.d)||row.d<=previous||row.d>receipt.checkedThrough||receipt.checkedThrough>pub.target)
      throw Error('行情日期超出核验范围或顺序异常');
    if(!Number.isFinite(row.c)||row.c<=0)throw Error('缺少有效收盘价');
    previous=row.d;
  }
  return {item,receipt,current:pub.runId===receipt.runId&&receipt.checkedThrough===pub.target};
}

function mountResearchReaders(host){
  const panels=[...document.querySelectorAll('.share-context')];
  if(!panels.length)return;
  let generation=0;
  async function read(){
    const version=++generation;
    const panel=panels.find(el=>el.closest('.view.active'));
    if(!panel||document.hidden)return;
    const message=panel.querySelector('[data-share-feed]');
    message.textContent='正在核对采集中心发布记录…';
    const [raw,adjusted]=await Promise.allSettled([request(paperUrl),request('/market-data-api/status')]);
    if(version!==generation)return;
    const p=raw.value?.publication,q=adjusted.value?.last_success;
    message.textContent=[
      p?'全市场不复权 · '+p.target+' 核验 '+count(p.stocks)+' 只':'全市场日K暂无可读回执',
      q?.adjust==='qfq'?'观察池前复权 · '+q.data_date+' 发布 '+count(q.stocks)+' 只':'前复权发布待核对',
      '报告与信号日期以各自版本为准'
    ].join('　|　');
  }
  for(const panel of panels){
    const form=panel.querySelector('form'),input=form.querySelector('input'),result=panel.querySelector('[data-share-result]');
    let revision=0;
    input.addEventListener('input',()=>{revision++;result.replaceChildren();});
    form.addEventListener('submit',async event=>{
      event.preventDefault();
      const code=input.value.trim(),current=++revision;
      if(!/^\d{6}$/.test(code))return;
      result.textContent='正在读取本地日K…';
      try{
        const feed=await request('/paper/api/market?source=a-share-unified&code='+code);
        if(current!==revision)return;
        const data=publishedSymbol(feed,code),item=data.item;
        const list=document.createElement('ol');
        for(const row of item.day.slice(-5))list.append(node('li',row.d+'　收盘 '+row.c+' 元'));
        result.replaceChildren(node('strong',item.name+' '+code+' · 不复权 · '+(data.current?'本轮已核验':'历史批次')+
          ' · 核验至 '+data.receipt.checkedThrough+' · 批次 '+short(data.receipt.runId)),list);
      }catch(error){if(current===revision)result.textContent=error.message;}
    });
  }
  host.addEventListener('platform:viewchange',read);
  document.addEventListener('visibilitychange',read);
  read();
}

export function mountCollectionSharing({root,isVisible}){
  if(!root)return;
  mountResearchReaders(window);
  const find=selector=>root.querySelector(selector);
  const refresh=find('[data-share-refresh]'),auto=find('[data-share-auto]'),message=find('[data-share-message]');
  const records=find('[data-share-records]');
  const info=key=>find('[data-share-info="'+key+'"]');
  const create=scope=>find('[data-share-scope="'+scope+'"] [data-share-create]');
  const key='mquant.collection.sharing.autoCheck';
  try{auto.checked=localStorage.getItem(key)!=='off';}catch{auto.checked=true;}
  let active=false,reading=false,timer,busy=false,pending=false;
  const jobs=new Map();
  function card(id,tone,title,...lines){
    const badge=node('span',title);
    badge.className='share-status';
    badge.dataset.tone=tone;
    info(id).replaceChildren(badge,...lines.filter(Boolean).map(line=>node('p',line)));
  }
  function renderResearch(scope,result,target){
    const {allowed,running,reason}=researchAvailability(scope,result);
    const {publication:p,ready:r,job}=result;
    const late=p?.lastDate&&target&&p.lastDate<target;
    const state=running?'正在生成快照':reason?'暂不可生成':late?'前复权数据较早':'可生成快照';
    const error=job?.state==='failed'?job.error||'上轮生成失败':'';
    const created=job?.state==='succeeded'&&job.snapshotId===r?.snapshotId;
    card(scope,error?'error':reason||late?'wait':running?'info':'ok',error?'上轮失败':state,
      p?'前复权 '+p.lastDate+' · 名单匹配 '+count(p.coverage?.completed)+' / '+count(p.coverage?.requested)+' 只':'',
      reason,error,r?(created?'已生成':'可用历史快照')+' · '+r.lastDate+' · '+short(r.snapshotId):'尚无已核验的研究快照');
    if(p?.missingCodes?.length){
      const details=document.createElement('details');
      details.append(node('summary','缺失股票 '+p.missingCodes.length+' 只'),node('p',p.missingCodes.join('、')));
      info(scope).append(details);
    }
    if(r)records.append(node('p',titles[scope]+' · '+r.lastDate+' · '+r.snapshotId));
    if(job)records.append(node('p',titles[scope]+'最近任务 · '+job.jobId+' · '+({running:'生成中',succeeded:'完成',failed:'失败'}[job.state]||'待确认')));
    if(running)jobs.set(scope,job.jobId);else jobs.delete(scope);
    create(scope).disabled=!allowed||busy;
  }
  function schedule(){
    clearTimeout(timer);
    if(!active||!isVisible()||busy)return;
    if(jobs.size||auto.checked)timer=setTimeout(update,jobs.size?6000:300000);
  }
  async function update(){
    if(!isVisible())return;
    if(reading||busy){pending=true;return;}
    reading=true;
    clearTimeout(timer);
    refresh.disabled=true;
    for(const scope of scopes)create(scope).disabled=true;
    message.textContent='正在核对发布批次、回测窗口和研究名单…';
    try{
      const [paper,bt,link,mapping,...research]=await Promise.allSettled([
        request(paperUrl),request('/strategy-backtest-api/paper-inputs/status'),
        request('/paper/api/strategy-collection/status'),
        request('/research-data-api/status?scope=return-mapping&source=sina'),...scopes.map(scope=>request(researchUrl(scope)))
      ]);
      if(!isVisible())return;
      records.replaceChildren();
      const p=paper.value?.publication,b=bt.value,l=link.value;
      if(p?.runId){
        card('paper','ok','已读取发布回执','本轮 '+p.target+' · 核验 '+count(p.stocks)+' 只 · 历史已发布 '+count(p.totalStocks)+' 只',
          '不复权日K · 批次 '+short(p.runId),!l?'策略跟随状态读取失败':l.enabled?
            (l.ready?'报价与分钟跟随策略池 · '+count(l.targetCount)+' 只':l.reason||'等待有效策略名单'):'报价与分钟使用手选名单');
        records.append(node('p','全市场日K · '+p.target+' · '+p.runId));
      }else card('paper','wait','等待日K发布',paper.reason?.message);
      if(b?.source==='paper-daily'){
        const aligned=samePublication(p,b.publication),range=b.availableRange,s=b.latest;
        const running=b.preparation?.state==='running';
        card('backtest',aligned&&b.canPrepare?'info':'wait',running?'正在冻结':!aligned?'批次待核对':b.canPrepare?'最新行情同批次 · 新建前需核验区间':'准备条件不足',
          range&&b.metadata?'沪深300 · 可核验 '+range.start+' 至 '+range.end:'',
          b.reason||b.preparation?.error,archiveLabel(s,b.publication));
        for(const row of b.snapshots||[])records.append(node('p','回测 · '+row.period.start+' 至 '+row.period.end+' · '+row.snapshotId+' · 发布批次 '+(row.publicationRunId||'未知')));
        if(running)jobs.set('backtest',b.preparation.jobId);else jobs.delete('backtest');
      }else {jobs.delete('backtest');card('backtest','error','回测状态不可用',bt.reason?.message);}
      scopes.forEach((scope,i)=>{
        try{
          if(research[i].reason)throw research[i].reason;
          renderResearch(scope,research[i].value,p?.target);
        }catch(error){jobs.delete(scope);card(scope,'error','研究状态不可用',error.message);}
      });
      jobs.delete('mapping-sina');
      try{
        if(mapping.reason)throw mapping.reason;
        const snap=mappingSnapshot(mapping.value),job=mapping.value.job;
        const running=job?.state==='running',late=snap&&snap.lastDate<p?.target;
        if(running){
          jobs.set('mapping-sina',job.jobId);
          create('return-mapping').disabled=true;
        }
        card('mapping-sina',running?'info':!snap||late?'wait':'ok',
          running?'正在采集研究名单':job?.state==='failed'?(snap?'采集失败 · 保留历史快照':'采集未通过') :snap?late?'快照日期较早':'研究快照可用':'等待研究快照',
          snap?'新浪前复权 · '+snap.lastDate+' · '+count(snap.assets)+' 只 · '+count(snap.rows)+' 行':'新浪前复权 · 按收益映射名单独立采集',
          running?'已完成 '+count(job.progress?.completed)+' / '+count(job.progress?.requested)+' 只':job?.state==='failed'?job.error:'',
          snap?'在研究行情中选择“使用已核验快照重算”':'进入收益映射查看取数和计算选项');
        if(job?.state==='failed'&&job.progress?.failures?.length){
          const detail=document.createElement('details');
          const progress=job.progress;
          detail.append(node('summary','通过 '+count(progress.completed)+' / '+count(progress.requested)+' 只 · 查看 '+count(progress.failed)+' 只失败原因'));
          for(const row of progress.failures)detail.append(node('p',row.code+' '+row.name+' · '+row.error));
          info('mapping-sina').append(detail);
        }
        if(snap)records.append(node('p','收益映射 · 新浪 · '+snap.lastDate+' · '+snap.snapshotId));
      }catch(error){card('mapping-sina','error','独立研究快照不可用',error.message);}
      const partial=[paper,bt,link,mapping,...research].some(r=>r.status==='rejected');
      message.textContent=(partial?'部分状态读取失败':'上次核对')+' · '+clock()+'　核对仅读取状态，不更新行情或快照';
      if(!records.childElementCount)records.textContent='暂无可读记录';
    }finally{
      reading=false;refresh.disabled=false;
      if(pending){pending=false;void update();}else schedule();
    }
  }
  for(const scope of scopes)create(scope).addEventListener('click',async()=>{
    if(busy||reading||create(scope).disabled||!isVisible())return;
    busy=true;refresh.disabled=true;clearTimeout(timer);
    for(const s of scopes)create(s).disabled=true;
    message.textContent='正在复核已保存的参数与名单…';
    let error;
    try{
      const result=await createPublishedSnapshot(scope);
      jobs.set(scope,result.job.jobId);
    }catch(e){error=e.message;}
    finally{busy=false;refresh.disabled=false;}
    await update();
    if(error)message.textContent=titles[scope]+' · '+error+'。请核对任务记录后再试。';
  });
  auto.addEventListener('change',()=>{
    try{localStorage.setItem(key,auto.checked?'on':'off');}catch{}
    schedule();
  });
  refresh.addEventListener('click',update);
  root.addEventListener('click',event=>{
    const action=event.target.closest('[data-share-go]');
    const go=action?.dataset.shareGo;
    if(!go)return;
    if(go==='new'||go==='archives'){
      document.querySelector('[data-view-target="data-backtest"]').click();
      document.querySelector('#db-paper-refresh').click();
      if(go==='new')document.querySelector('#db-archive-new').click();
      else{
        document.querySelector('#db-archive-body').open=true;
        document.querySelector('#db-archive-refresh').click();
        document.querySelector('#db-input-archive-panel').scrollIntoView();
      }
      return;
    }
    const view=go==='return-mapping'?'backtest-center':go;
    document.querySelector('[data-subview-target="'+view+'"]')?.click();
    const panel=document.getElementById(view+'-view');
    if(scopes.includes(go))panel?.querySelector('.research-market-data')?.dispatchEvent(new CustomEvent('collection:source',{detail:action.dataset.shareSource||'published'}));
    (panel?.querySelector('.research-market-data')||panel)?.scrollIntoView({block:'start'});
  });
  return {sync(){
    const visible=isVisible();
    if(visible===active)return;
    active=visible;
    if(active)void update();else clearTimeout(timer);
  }};
}
