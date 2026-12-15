const categories={bars:'K线行情',quotes:'分钟与报价',finance:'财报与基本面',reference:'证券与指数',factor:'因子与资金流',strategy:'策略与研究',backtest:'回测与压力测试',archive:'归档与核验',other:'待分类'};
const palette=['#3267e7','#02a591','#9660d8','#398cca','#ef8950','#757deb','#d46388','#6c88a8','#d39525'];
const titles={'unified-history':'全市场合并历史','paper-market':'日K发布回执','daily-updates':'日K增量更新','all-market-daily':'全市场日线','paper-universe':'模拟盘历史行情','intraday-trial':'盘中行情','history-archive':'历史存档','history-field-completion':'历史字段补齐','after-hours':'盘后行情','processed':'已处理数据','index_enhancement':'指数增强','snapshots':'版本快照','a-share-2026-completion':'2026 年日K补齐','raw':'原始数据','results':'研究结果','paper-screen-sync':'选股同步','market-center':'行情中心','pipeline':'研究流水线','paper-market-screen':'市场筛选','runs':'运行结果'};
const n=x=>(x||0).toLocaleString('zh-CN');
function size(x){
  let k=0;while(x>=1024&&k<4){x/=1024;k++;}
  return x.toFixed(k?2:0)+' '+['B','KiB','MiB','GiB','TiB'][k];
}
const time=x=>x?new Date(x).toLocaleString('sv-SE',{timeZone:'Asia/Shanghai'}).slice(0,16):'—';
const esc=v=>String(v??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const title=g=>titles[g.folder.split('/').at(-1)]||g.folder.split('/').at(-1);
export function mountWarehouse(root,visible,snapshot){
  if(!root)return;
  const $=s=>root.querySelector(s);
  let active=false,timer,version=0,rows=[],filter='',offset=0,selection=null,data={},mode='groups',query='',state='';
  root.classList.add('wh');
  root.innerHTML=`<div class="share-banner"><div><h2>数据仓库</h2><p data-wh-time>正在载入本地索引…</p></div>
    <div class="share-actions"><button type="button" data-scan>立即检测</button></div></div>
    <div class="wh-message" role="status"></div>
    <section class="wh-panel"><div class="wh-metrics"></div><div class="wh-bar"></div><div class="wh-types"></div></section>
    <section class="wh-panel"><div class="wh-toolbar"><div class="wh-tabs"><button data-mode="groups">数据集</button><button data-mode="files">文件检索</button><button data-mode="history">检测记录</button></div>
    <div class="wh-actions"><select aria-label="文件状态"><option value="">在库</option><option value="added">本轮新增</option><option value="changed">变更或恢复</option><option value="missing">已缺失</option></select>
    <input type="search" aria-label="搜索仓库" placeholder="搜索数据集或目录"><button data-clear>重置</button></div></div>
    <div class="wh-crumb"></div><div class="wh-list"></div><div class="wh-foot"></div></section>
    <details class="wh-panel"><summary>数据范围与平台访问</summary><p>每 15 分钟扫描项目数据文件。按目录与内容类型分组，同组沿用手动分类。统计包含原始文件、快照和核验证据，更新时间取文件修改时间。入库仅登记元数据，使用时仍需通过对应的数据校验。</p>
    <p>跳过账户账本、私密配置、测试、临时目录和链接。请将新增数据保存在项目目录内。</p><div class="wh-usage"></div>
    <p>以下记录来自本次服务启动后已接入的业务模块。按来源统计成功读取或核验的批次，显示最近的版本或源时间。页面请求次数单独统计。</p>
    <div class="wh-supply wh-scroll"></div></details>`;
  const msg=$('.wh-message'),list=$('.wh-list'),foot=$('.wh-foot'),scan=$('[data-scan]'),search=$('input'),status=$('select');
  let readOnly=!!snapshot;
  function setReadOnly(value){
    readOnly=value;
    scan.hidden=value;
    $('[data-mode=files]').hidden=value;
    if(value&&mode==='files'){mode='groups';selection=null;offset=0;}
  }
  setReadOnly(readOnly);
  const total=(groups,key)=>groups.reduce((sum,g)=>sum+g[key],0);
  async function request(action,body){
    const r=await fetch('/api/warehouse/'+action,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{cache:'no-store'});
    if(r.status===404 && (action==='summary'||action==='state')){
      const saved=await fetch('/data/warehouse-index/summary.json',{cache:'no-store'});
      if(saved.ok&&saved.headers.get('content-type')?.includes('application/json')){
        const value=await saved.json();
        if(Array.isArray(value.groups)&&value.scans?.length)return {...value,offline:true};
      }
    }
    if(r.status===404)throw Error('仓库接口未加载，请重启平台服务后刷新。');
    if(r.status===401)throw Error('登录已失效，请刷新页面并重新登录。');
    const v=await r.json();if(!r.ok)throw Error(v.error||'仓库读取失败');return v;
  }
  function stats(){
    const all=total(rows,'count'),bytes=total(rows,'bytes'),last=data.scans?.[0];
    $('[data-wh-time]').textContent=(readOnly?'只读快照':'最近检测')+'　'+time(last?.at)+(data.nextAt?'　·　下次 '+time(data.nextAt).slice(-5):'');
    const slices=Object.entries(categories).map(([key,name],i)=>{
      const set=rows.filter(g=>g.category===key);
      return {name,key,count:total(set,'count'),bytes:total(set,'bytes'),color:palette[i]};
    });
    $('.wh-metrics').innerHTML=[['在库文件',n(all)],['占用空间',size(bytes)],['本轮新增',n(last?.added)],['已缺失',n(total(rows,'missing'))]].map(([name,value])=>`<div>${name}<strong>${value}</strong></div>`).join('');
    $('.wh-bar').innerHTML=slices.filter(s=>s.bytes).map(s=>`<span style="background:${s.color};flex:${s.bytes}" title="${s.name} · ${size(s.bytes)}"></span>`).join('');
    $('.wh-types').innerHTML=[{key:'',name:'全部分类',count:all,bytes,color:'#183969'},...slices].map(s=>`<button data-kind="${s.key}" aria-pressed="${s.key===filter}"><b><i style="background:${s.color}"></i>${s.name}</b><small>${n(s.count)} 份 · ${size(s.bytes)}</small></button>`).join('');
    accessStats(data);
  }
  function accessStats(data){
    $('.wh-usage').textContent='本次服务启动后的读取请求　'+(data.usage?.map(r=>r.name+' '+n(r.count)+' 次').join('　')||'暂无统计');
    const records=data.supply||[];
    $('.wh-supply').innerHTML=records.length?
      '<table><thead><tr><th>业务</th><th>来源</th><th>次数</th><th>最近批次或时间</th><th>最近读取（北京）</th></tr></thead><tbody>'+
      records.map(r=>`<tr><td>${esc(r.name)}</td><td>${esc(r.source)}</td><td>${n(r.count)}</td>
        <td title="${esc(r.version)}">${esc(r.version?.length>32?r.version.slice(0,12):r.version||'—')}</td><td>${time(r.last)}</td></tr>`).join('')+
      '</tbody></table>':'暂无业务取数记录';
  }
  function updateState(s){
    scan.disabled=!!s.running;
    if(s.offline){msg.textContent='当前服务未加载仓库接口，正在显示上次检测结果。重启平台服务后可检测新文件。';return;}
    msg.textContent=s.lastError||(s.running?'检测中 · 已检查 '+n(s.progress)+' 份文件，当前展示上次完整索引':snapshot?'此快照支持分类筛选和目录搜索，文件检索与修改分类请进入平台。':!s.nextAt?'自动检测未启动，可手动检测。':'自动登记已开启 · 分类色条按存储空间分布，点击分类筛选数据。');
  }
  function table(headers,body){
    list.innerHTML=body?`<div class="wh-scroll"><table><thead><tr>${headers.map(k=>'<th>'+k+'</th>').join('')}</tr></thead><tbody>${body}</tbody></table></div>`:
      `<p class="wh-empty">${filter==='finance'&&!query?'当前未识别到财报文件。可将资产负债表、利润表或现金流量表放入项目数据目录后重新检测。':'没有匹配的记录。'}</p>`;
  }
  function page(count,limit){
    foot.innerHTML=`<span>共 ${n(count)} ${mode==='files'?'份文件':'组'}　·　第 ${Math.floor(offset/limit)+1} / ${Math.max(1,Math.ceil(count/limit))} 页</span><div><button data-step="-${limit}" ${offset?'':'disabled'}>上一页</button> <button data-step="${limit}" ${offset+limit<count?'':'disabled'}>下一页</button></div>`;
  }
  async function display(){
    const rev=++version;
    stats();
    for(const b of root.querySelectorAll('[data-mode]'))b.setAttribute('aria-pressed',String(b.dataset.mode===mode));
    $('.wh-actions').hidden=mode==='history';
    $('.wh-crumb').textContent=mode==='history'?'最近 10 次项目检测':(selection?selection.folder+' · ':'')+(categories[filter]||'全部分类')+'　·　'+(mode==='files'?'按文件修改时间排序':'按占用空间排序');
    foot.innerHTML='';
    if(mode==='history'){
      table(['检测时间','新增','修改','缺失','恢复','耗时'],(data.scans||[]).map(s=>`<tr><td>${time(s.at)}</td><td>+${n(s.added)}</td><td>${n(s.updated)}</td><td>${n(s.lost)}</td><td>${n(s.restored)}</td><td>${(s.duration/1000).toFixed(1)} 秒</td></tr>`).join(''));return;
    }
    search.placeholder=mode==='files'?'输入股票代码或文件名':'搜索数据集或目录';
    if(mode==='files'){
      const params=new URLSearchParams({offset,q:query,type:filter,state});
      if(selection){params.set('folder',selection.folder);params.set('kind',selection.kind);}
      list.textContent='正在检索文件…';
      try{
        const result=await request('files?'+params);
        if(rev!==version)return;
        table(['文件与路径','分类','大小','最后修改','状态'],result.files.map(f=>`<tr><td><b>${esc(f.path.split('/').at(-1))}</b><small>${esc(f.path)}</small></td><td>${categories[f.category]}</td><td>${size(f.bytes)}</td><td>${time(f.mtime)}</td><td>${f.missing?'已缺失':'在库'}</td></tr>`).join(''));
        page(result.total,30);
      }catch(e){if(rev===version)list.textContent=e.message;}
      return;
    }
    const subset=rows.filter(g=>(!filter||g.category===filter)&&g[state||'count']>0&&
      [title(g),g.folder,g.formats,categories[g.category]].join(' ').toLowerCase().includes(query.toLowerCase()));
    const pick=g=>`<select data-label="${rows.indexOf(g)}" aria-label="调整分组分类"><option value="auto">自动 · ${categories[g.kind]}</option>${Object.entries(categories).map(([k,v])=>`<option value="${k}" ${g.assigned===k?'selected':''}>${v}</option>`).join('')}</select>`;
    table(['数据集与来源目录','分类','文件数','占用空间','最后修改',readOnly?'格式':'管理'],subset.slice(offset,offset+10).map(g=>`<tr><td><b>${esc(title(g))}</b><small>${esc(g.folder)}</small></td><td>${readOnly?categories[g.category]:pick(g)}</td><td>${n(g[state||'count'])}</td><td>${size(g.bytes)}</td><td>${time(g.latest)}</td><td>${readOnly?esc(g.formats):`<button data-open="${rows.indexOf(g)}">查看文件</button>`}</td></tr>`).join(''));
    page(subset.length,10);
  }
  function reset(next='groups',kind=''){
    selection=null;filter=kind;query=search.value='';state=status.value='';mode=next;offset=0;void display();
  }
  let polling=false,debounce;
  function schedule(ms){
    clearTimeout(timer);
    if(active&&!snapshot)timer=setTimeout(()=>refresh(true),ms);
  }
  async function refresh(light=false){
    if(polling||!active)return;
    polling=true;
    try{
      const s=snapshot||await request(light?'state':'summary');
      if(!active)return;
      if(light&&!s.offline&&!s.running&&(data.offline||scan.disabled||s.nextAt!==data.nextAt||!data.groups))Object.assign(s,await request('summary'));
      if(s.groups){setReadOnly(!!(s.offline||snapshot));data=s;rows=s.groups;await display();}
      else if(s.usage){Object.assign(data,{usage:s.usage,supply:s.supply});accessStats(data);}
      updateState(s);schedule(s.running?1500:30000);
    }catch(e){
      if(!data.scans?.length)$('[data-wh-time]').textContent='本次未能读取索引';
      msg.textContent=e.message;
      schedule(30000);
    }
    finally{polling=false;}
  }
  root.addEventListener('click',async event=>{
    const b=event.target.closest('button');if(!b)return;
    const a=b.dataset;
    if('kind'in a)reset(mode==='files'?'files':'groups',a.kind);
    if('clear'in a)reset();
    if(a.mode)reset(a.mode,filter);
    if(a.step){offset+=Number(a.step);void display();}
    if(a.open!=null){selection=rows[a.open];mode='files';query=search.value='';offset=0;void display();}
    if(b===scan){
      scan.disabled=true;
      try{updateState(await request('scan',{}));schedule(900);}
      catch(e){scan.disabled=false;msg.textContent=e.message;}
    }
  });
  root.addEventListener('change',async event=>{
    const el=event.target;
    if(el===status){state=status.value;offset=0;void display();}
    if(el.dataset.label!=null){
      const g=rows[el.dataset.label];el.disabled=true;
      try{data=await request('label',{folder:g.folder,kind:g.kind,assigned:el.value});rows=data.groups;offset=0;msg.textContent='已保存分类 · 同组新增文件将沿用这项设置';}
      catch(e){msg.textContent=e.message;}
      void display();
    }
  });
  search.addEventListener('input',()=>{clearTimeout(debounce);query=search.value.trim();offset=0;debounce=setTimeout(display,230);});
  return {sync(){
    if(active===visible())return;
    active=visible();if(active)void refresh();else{clearTimeout(timer);clearTimeout(debounce);version++;}
  }};
}
