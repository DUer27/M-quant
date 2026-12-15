const labels={balance:'新浪 · 资产负债表',income:'新浪 · 利润表',cash:'新浪 · 现金流量表',period:'东财 · 按报告期',quarter:'东财 · 按单季度'};
const esc=v=>String(v??'—').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
function fmt(v){
  if(v==null)return '—';
  if(!/^-?\d+(\.\d+)?$/.test(v))return String(v);
  const [whole,fraction]=String(v).replace(/(\.\d*?)0+$/,'$1').split('.');
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g,',')+(fraction?'.'+fraction:'');
}
const options=items=>items.map(([key,text])=>'<option value="'+esc(key)+'">'+esc(text)+'</option>').join('');
function grid(columns,rows){
  return '<div class="fr-scroll"><table><thead><tr>'+columns.map(x=>'<th>'+esc(x)+'</th>').join('')+
    '</tr></thead><tbody>'+rows.map(row=>'<tr>'+row.map(x=>'<td>'+esc(x)+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
}
function disclosure(title,body){
  return '<details><summary>'+esc(title)+'</summary>'+body+'</details>';
}
export function auditView(a){
  const details=[...a.errors,...a.warnings];
  const checks=a.checks.map(c=>[c.field,c.source,fmt(c.left),fmt(c.right),fmt(c.delta),c.reason||'通过']);
  const duplicates=a.duplicates.map(d=>[labels[d.table],d.field,d.entries.map(e=>(e.id||'标题')+' #'+e.position+' · '+fmt(e.value)).join(' / '),d.action]);
  const missing=Object.entries(a.missing).filter(([,fields])=>fields.length);
  return '<p class="'+(details.length?'fr-warn':'')+'">'+esc(details.join(' · ')||'关键项均通过核验')+'</p>'+
    grid(['核验项','比较顺序','左值','右值','差额（左 − 右）','结果'],checks)+
    (duplicates.length?disclosure('同名字段 · '+duplicates.length,grid(['报表','字段','字段编号、位置与数值','处理'],duplicates)):'')+
    disclosure('空值及隔离字段 · '+missing.reduce((n,[,f])=>n+f.length,0),missing.map(([t,fields])=>'<p>'+esc(labels[t]+' · '+fields.join('、'))+'</p>').join(''))+
    disclosure('各表公告日',grid(['来源','公告日'],Object.entries(a.notices).map(([k,v])=>[labels[k],v])));
}
export function mountFinancialReports(root,visible,fetcher=fetch){
  if(!root)return;
  root.classList.add('wh','fr');
  root.innerHTML=`<div class="share-banner"><div><h2>财报与指标</h2><p>新浪三大财报 · 东方财富报告期与单季指标</p></div>
    <form class="share-actions"><label>股票代码 <input aria-label="沪深股票代码" inputmode="numeric" maxlength="6" required value="600000"></label>
    <button type="submit">查询已存</button><button type="button" data-collect>采集并核验</button></form></div>
    <div role="status"></div><div data-results></div>
    <p>仅手动采集沪深股票库中的单只股票。金额以元计，差额容差 0.01 元。空值显示为 —，冲突值不自动换算。历史值可能经过修订，使用时请核对公告日及采集版本。</p>`;
  const $=s=>root.querySelector(s),input=$('input'),button=$('[data-collect]'),status=$('[role=status]'),results=$('[data-results]');
  let timer,active=false,request=0,current='';
  async function api(url,opts){
    const response=await fetcher(url,opts),data=await response.json();
    if(!response.ok)throw Error(data.error||'读取失败，请重新查询');
    return data;
  }
  function render(data,review){
    results.innerHTML=(data?`<section class="wh-panel"><h3>已发布 · ${data.passed} 期</h3>
      <p>${esc(data.collectedAt)} · 版本 ${esc(data.version)}</p>
      <div class="fr-filters"><label>报告期 <select data-report>${options(data.records.map(r=>[r.date,r.date]))}</select></label>
      <label>查看 <select data-table>${options([['metrics','标准指标'],...Object.entries(labels)])}</select></label></div><div data-values></div></section>`:'')+
      (review?`<section class="wh-panel"><h3>最近核验 · ${review.passed} 期通过，${review.total-review.passed} 期待复核</h3>
      <p>${esc(review.collectedAt)} · 版本 ${esc(review.version)}</p>
      <label>核验期 <select data-audit>${options(review.audits.map(a=>[a.date,a.date+' · '+(!a.ok?'待复核':a.warnings.length?'通过，有提示':'通过')]))}</select></label>
      <div data-checks></div>${disclosure('原始响应与校验值',grid(['来源','期数','AKShare','SHA-256'],Object.entries(review.sources).map(([key,s])=>[labels[key],s.count,s.akshare,s.sha256])))}</section>`:'');
    if(review){
      const audit=$('[data-audit]');
      const show=()=>{$('[data-checks]').innerHTML=auditView(review.audits.find(a=>a.date===audit.value));};
      audit.onchange=show;show();
    }
    if(data){
      const report=$('[data-report]'),table=$('[data-table]');
      const show=()=>{
        const r=data.records.find(r=>r.date===report.value),summary=table.value==='metrics';
        const rows=Object.entries(summary?r.metrics:r.tables[table.value]).map(([k,v])=>[k,fmt(v),summary?data.units[k]:'源表口径']);
        $('[data-values]').innerHTML='<p>最晚公告日 '+esc(r.notice)+' · '+esc(r.warnings.join(' · ')||'关键项通过')+'</p>'+grid(['字段','数值','单位'],rows);
      };
      table.onchange=show;
      report.onchange=()=>{show();if(review?.version===data.version){$('[data-audit]').value=report.value;$('[data-audit]').onchange();}};
      show();
    }
  }
  async function load(code,refresh=false,poll=false){
    clearTimeout(timer);
    const id=++request;
    if(!poll){results.innerHTML='';status.textContent='正在查询…';}
    button.disabled=true;
    if(!/^[036]\d{5}$/.test(code)){status.textContent='请输入六位沪深股票代码';button.disabled=false;return;}
    current=code;
    try{
      if(refresh)await api('/financial-api/refresh',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code})});
      const s=await api('/financial-api/status?code='+code);
      if(id!==request)return;
      const message=s.running?'双源采集中，已发布版本仍可查询':s.attempt?.error||
        (s.published?'已发布至 '+s.published.latest:'暂无数据，点击「采集并核验」获取财报');
      status.textContent=code+' '+s.name+' · '+message;
      if(!poll||!s.running){
        const [data,review]=await Promise.all([
          s.published&&api('/api/warehouse/read/finance?code='+code+'&version='+s.published.version),
          s.review&&api('/financial-api/audit?code='+code+'&version='+s.review.version)
        ]);
        if(id!==request)return;
        render(data,review);
      }
      if(s.running&&visible())timer=setTimeout(()=>load(code,false,true),1800);
      else button.disabled=false;
    }catch(error){
      if(id===request){status.textContent=code+' · '+error.message;button.disabled=false;}
    }
  }
  $('form').onsubmit=e=>{e.preventDefault();void load(input.value.trim());};
  button.onclick=()=>load(input.value.trim(),true);
  return {sync(){
    if(!visible()){active=false;clearTimeout(timer);return;}
    if(!active){active=true;void load(current||input.value.trim());}
  }};
}
