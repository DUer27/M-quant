import {COMPARISON_CHART_GROUPS,comparisonChartModel,comparisonMetricChart,formatComparisonValue} from './comparison-chart-model.js?v=20261201';
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let chartSequence=0;
/** 只消费对比接口的实际指标，自动接纳新策略；不执行策略或补造不可用数值。 */
export function mountComparisonCharts({container}){
  const stylesheet=new URL('./comparison-charts.css?v=20261201',import.meta.url);
  if(![...document.querySelectorAll('link[rel="stylesheet"]')].some(link=>new URL(link.href).pathname===stylesheet.pathname)){
    const link=document.createElement('link');link.rel='stylesheet';link.href=stylesheet.href;document.head.append(link);
  }
  let data=null,model=null,group='key',period=null,playing=true,cards=[],generation=0;
  const motion=matchMedia('(prefers-reduced-motion: reduce)');
  container.classList.add('bc-comparison');container.hidden=true;
  container.innerHTML=`<div class="bc-heading"><div><h4>指标柱状图对比</h4><p>同一张图比较同一个指标；不同指标使用独立纵轴。</p></div><div class="bc-animation-controls"><button type="button" class="db-button" data-bc="toggle">暂停动画</button><button type="button" class="db-button" data-bc="replay">重播动画</button><span data-bc="status" role="status" aria-live="polite"></span></div></div><div class="bc-filters"><label>指标分类<select data-bc="group">${COMPARISON_CHART_GROUPS.map(item=>`<option value="${item.id}">${esc(item.label)}</option>`).join('')}</select></label><label>对比分期<select data-bc="period"></select></label></div><div data-bc="legend" class="bc-legend" aria-label="图表策略图例"></div><div data-bc="cards" class="bc-cards"></div><p class="bc-footnote">新策略完成回测并进入对比结果后自动套用同一套图表。没有成功结果或不可计算的指标不画柱，也不补0；最大回撤区间等日期信息保留在指标详情中。</p>`;
  const field=id=>container.querySelector(`[data-bc="${id}"]`);
  const observer=new IntersectionObserver(entries=>{for(const entry of entries){const card=cards.find(card=>card.element===entry.target);if(card){card.visible=entry.isIntersecting&&entry.intersectionRatio>0;reconcile(card);}}},{threshold:[0,.05]});
  function visible(card){return card.visible&&!document.hidden&&!card.element.closest('[hidden],details:not([open])');}
  function updateStatus(){
    const count=cards.filter(card=>card.hasValues).length,complete=cards.filter(card=>card.hasValues&&card.complete).length,finished=count===complete;
    container.dataset.animationState=!data?'empty':!count?'unavailable':finished?'complete':playing?'playing':'paused';
    field('toggle').disabled=!count||finished;field('replay').disabled=!count;
    field('toggle').textContent=finished?'播放完成':playing?'暂停动画':'继续动画';
    field('status').textContent=!data?'':!count?'当前分类暂无可绘制数值':finished?'展示完成':`${playing?'逐柱展示':'已暂停'} · ${complete}/${count}项完成`;
  }
  function reconcile(card){
    if(card.complete)return;
    const run=playing&&visible(card);
    for(const animation of card.animations){if(run&&animation.playState==='paused')animation.play();else if(!run&&animation.playState==='running')animation.pause();}
  }
  function stop(){generation++;observer.disconnect();for(const card of cards)for(const animation of card.animations)animation.cancel();cards=[];}
  function render(){
    stop();if(!data)return;
    model=comparisonChartModel(data,period);period=model.period;
    field('period').innerHTML=model.periods.map(value=>`<option value="${esc(value)}">${esc(value)}</option>`).join('');field('period').value=period??'';
    field('period').parentElement.hidden=model.periods.length<2;
    field('legend').innerHTML=model.rows.map(row=>`<div class="bc-legend-item"><span class="bc-letter" style="--bc-color:${row.color}">${row.letter}</span><span><strong>${esc(row.strategyName)}</strong><small>${esc(row.engineLabel||'回测')} · ${esc(String(row.runId||row.id).slice(0,8))} · ${esc(row.start)}—${esc(row.end)}</small></span></div>`).join('');
    const category=COMPARISON_CHART_GROUPS.find(item=>item.id===group)||COMPARISON_CHART_GROUPS[0];
    const definitions=category.ids?category.ids.map(id=>model.definitions.find(def=>def.id===id)).filter(Boolean):model.definitions;
    field('cards').innerHTML=definitions.map(def=>{
      const metric=comparisonMetricChart(def,model.rows),id=`bc-metric-${++chartSequence}`,summary=metric.bars.map(bar=>`${bar.row.letter} ${bar.row.strategyName}：${bar.available?bar.label:bar.reason}`).join('；');
      return `<figure class="bc-card" data-bc-metric="${esc(def.id)}"><figcaption><h5 id="${id}">${esc(def.label)}</h5><span>${esc(metric.unit)}</span></figcaption><p class="bc-direction">${esc(metric.direction)}</p>${metric.availableCount?`<div class="bc-plot-scroll"><div class="bc-plot" style="--bc-minplot:${metric.bars.length*54}px" role="img" aria-labelledby="${id}" aria-label="${esc(summary)}">${metric.ticks.map(tick=>`<div class="bc-grid-line" style="bottom:${tick.position}%" aria-hidden="true"><span>${esc(formatComparisonValue(def,tick.value,{axis:true}))}</span></div>`).join('')}<div class="bc-zero" style="bottom:${metric.zero}%" aria-hidden="true"></div><div class="bc-columns" aria-hidden="true">${metric.bars.map((bar,index)=>`<div class="bc-slot" style="left:${index/metric.bars.length*100}%;width:${100/metric.bars.length}%"><div class="bc-bar${bar.negative?' bc-negative':''}${bar.available?'':' bc-no-value'}" data-bc-bar="${index}" data-value="${bar.value??''}" style="bottom:${bar.bottom}%;height:${bar.height}%;background:${bar.row.color};transform-origin:center ${bar.negative?'top':'bottom'};transform:scaleY(0)"></div><span class="bc-value${bar.negative?' bc-value-negative':''}" data-bc-value="${index}" style="bottom:${bar.negative?bar.bottom:bar.bottom+bar.height}%;opacity:0">${esc(bar.available?bar.label:'--')}</span><span class="bc-axis-label">${bar.row.letter}</span></div>`).join('')}</div></div></div>`:'<div class="bc-no-data">暂无可比较数值</div>'}${metric.bars.filter(bar=>!bar.available).map(bar=>`<p class="bc-missing">${bar.row.letter}：${esc(bar.reason)}</p>`).join('')}</figure>`;
    }).join('')||'<p class="bc-no-data">此分类暂无数值指标。</p>';
    const token=generation;
    for(const element of field('cards').querySelectorAll('.bc-card')){
      const plot=element.querySelector('.bc-plot');
      if(plot){plot.removeAttribute('aria-labelledby');plot.setAttribute('aria-label',element.querySelector('h5').textContent+'；'+plot.getAttribute('aria-label'));}
      const hasValues=[...element.querySelectorAll('[data-bc-bar]')].some(bar=>bar.dataset.value!=='');
      const card={element,animations:[],visible:false,hasValues,complete:motion.matches||!hasValues};
      for(const bar of element.querySelectorAll('[data-bc-bar]')){
        const label=element.querySelector(`[data-bc-value="${bar.dataset.bcBar}"]`),index=Number(bar.dataset.bcBar);
        if(motion.matches){bar.style.transform='scaleY(1)';label.style.opacity='1';continue;}
        if(bar.dataset.value!==''){
          const animation=bar.animate([{transform:'scaleY(0)'},{transform:'scaleY(1)'}],{duration:680,delay:index*150,fill:'both',easing:'cubic-bezier(.2,.7,.25,1)'});animation.pause();animation.currentTime=0;card.animations.push(animation);
        }
        const fade=label.animate([{opacity:0},{opacity:1}],{duration:220,delay:index*150+120,fill:'both'});fade.pause();fade.currentTime=0;card.animations.push(fade);
      }
      cards.push(card);observer.observe(element);
      if(card.animations.length)Promise.all(card.animations.map(animation=>animation.finished)).then(()=>{if(token!==generation)return;card.complete=true;updateStatus();}).catch(()=>{});
    }
    updateStatus();
  }
  function replay(){playing=true;render();}
  function toggle(){if(cards.every(card=>card.complete||!card.hasValues)){replay();return;}playing=!playing;for(const card of cards)reconcile(card);updateStatus();}
  const visibility=()=>{for(const card of cards)reconcile(card);},changeMotion=()=>render();
  field('toggle').addEventListener('click',toggle);field('replay').addEventListener('click',replay);
  field('group').addEventListener('change',()=>{group=field('group').value;playing=true;render();});
  field('period').addEventListener('change',()=>{period=field('period').value;playing=true;render();});
  document.addEventListener('visibilitychange',visibility);motion.addEventListener('change',changeMotion);
  return {
    setComparison(value){stop();data=value;container.hidden=!value?.rows?.length;playing=true;if(container.hidden){field('cards').replaceChildren();updateStatus();return;}render();},
    clear(){stop();data=null;model=null;container.hidden=true;field('cards').replaceChildren();updateStatus();},
    destroy(){stop();document.removeEventListener('visibilitychange',visibility);motion.removeEventListener('change',changeMotion);},
  };
}
