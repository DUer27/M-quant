import {createChartSvg} from './data-backtest-io.js';

const svgNamespace='http://www.w3.org/2000/svg';
const millisecondsPerDay=500;
let clipSequence=0;
const percent=value=>Number.isFinite(value)?`${(value*100).toFixed(2)}%`:'--';
const text=(element,value)=>{if(element.textContent!==value)element.textContent=value;};
function svgElement(name,attributes={}){
  const element=document.createElementNS(svgNamespace,name);
  for(const [key,value] of Object.entries(attributes))element.setAttribute(key,String(value));
  return element;
}
function compactChart(svg,report,mode,compactTitle){
  const x=value=>50+(Number(value)-76)*(460-50-18)/(1100-76-30);
  const y=value=>72+(Number(value)-82)*(330-72-58)/(440-82-68);
  svg.setAttribute('viewBox','0 0 460 330');svg.setAttribute('width','460');svg.setAttribute('height','330');
  for(const line of svg.querySelectorAll('line')){
    for(const key of ['x1','x2'])line.setAttribute(key,String(x(line.getAttribute(key))));
    for(const key of ['y1','y2'])line.setAttribute(key,String(y(line.getAttribute(key))));
  }
  for(const path of svg.querySelectorAll('polyline'))path.setAttribute('points',path.getAttribute('points').split(/\s+/).map(pair=>{const [px,py]=pair.split(',');return `${x(px).toFixed(2)},${y(py).toFixed(2)}`;}).join(' '));
  let legend=0;
  for(const label of svg.querySelectorAll('text')){
    const originalY=Number(label.getAttribute('y'));
    if(originalY===29){const full=compactTitle||report.strategy?.name||report.name||'策略回测',name=[...full].slice(0,14).join('')+([...full].length>14?'…':'');label.setAttribute('x','50');label.textContent=`${name} · ${mode==='drawdown'?'回撤':'累计收益'}`;}
    else if(originalY===57){label.setAttribute('x',String(75+130*legend++));label.setAttribute('font-size','14');}
    else if(originalY===428){label.setAttribute('x','50');label.setAttribute('y','318');label.setAttribute('font-size','11');label.textContent=`历史结果回放 · ${report.observations}个交易日`;}
    else if(originalY===398){label.setAttribute('x',String(x(label.getAttribute('x'))));label.setAttribute('y','293');label.setAttribute('font-size','12');}
    else{label.setAttribute('x',String(x(label.getAttribute('x'))));label.setAttribute('y',String(y(originalY)));label.setAttribute('font-size','12');}
  }
  [...svg.querySelectorAll('rect[y="52"]')].forEach((rect,index)=>rect.setAttribute('x',String(50+130*index)));
}

export function createChartPlaybackControls(){
  const controls=document.createElement('div');
  controls.className='sb-playback db-playback';controls.hidden=true;
  controls.setAttribute('role','group');controls.setAttribute('aria-label','历史曲线日期回放');
  controls.innerHTML=`<div class="sb-playback-toolbar"><button type="button" class="db-button" data-playback="toggle" disabled>播放</button><button type="button" class="db-button" data-playback="replay" disabled>从头重播</button><label>速度<select data-playback="speed" disabled><option value="0.5">0.5× · 慢速</option><option value="1" selected>1× · 标准</option><option value="2">2×</option><option value="4">4×</option><option value="16">16×</option><option value="64">64×</option></select></label><strong class="sb-playback-date">回放至 <time data-playback="date">--</time></strong><span data-playback="status" class="db-help" role="status" aria-live="polite">等待回测结果</span></div><label class="sb-playback-timeline">交易日期<input type="range" data-playback="seek" min="0" max="0" value="0" step="1" aria-label="拖动选择曲线回放日期" disabled></label><p data-playback="values" class="sb-playback-values"></p><p class="db-help">回测完成后按历史交易日期回放；指标为整段结果。1×约每0.5秒前进一个交易日，长区间可调速或拖动，导出保留完整结果。</p>`;
  return controls;
}

/** 所有策略共用的已完成结果回放；不执行策略，不修改原始曲线或导出。 */
export function mountChartPlayback({container,controls,fieldAttribute='data-playback',fieldPrefix='',compactTitle,autoPlay=true}={}){
  if(!container)throw Error('日期回放缺少图表容器');
  if(!controls){controls=createChartPlaybackControls();container.before(controls);}
  container.classList.add('db-chart');
  const field=name=>controls.querySelector(`[${fieldAttribute}="${fieldPrefix}${name}"]`);
  const toggle=field('toggle'),replay=field('replay'),speedInput=field('speed'),seek=field('seek');
  const date=field('date'),status=field('status'),values=field('values');
  const reducedMotion=window.matchMedia('(prefers-reduced-motion: reduce)');
  let report=null,mode='return',progress=0,intent=false,visible=false,speed=1;
  let animationFrame=null,lastTime=null,chart=null,disposed=false;
  const lastIndex=()=>Math.max(0,(report?.series.length||1)-1);
  function stopFrame(){if(animationFrame!==null)cancelAnimationFrame(animationFrame);animationFrame=null;lastTime=null;}
  function intersectsViewport(){
    if(document.hidden||!container.isConnected||container.closest('details:not([open]),[hidden]'))return false;
    const bounds=container.getBoundingClientRect();
    return bounds.width>0&&bounds.height>0&&bounds.bottom>0&&bounds.top<innerHeight&&bounds.right>0&&bounds.left<innerWidth;
  }
  function syncControls(){
    const state=!report?'empty':progress>=lastIndex()?'complete':!intent?'paused':visible?'playing':'waiting';
    controls.dataset.playbackState=state;
    toggle.disabled=replay.disabled=seek.disabled=speedInput.disabled=!report||lastIndex()===0;
    text(toggle,state==='complete'?'重播':intent?'暂停':'播放');
    toggle.setAttribute('aria-pressed',String(intent));
    text(status,({empty:'等待回测结果',complete:autoPlay?'回放完成':'已展示完整曲线',paused:'已暂停',playing:'正在按日期回放',waiting:'图表显示后继续回放'})[state]);
  }
  function pointAtX(points,x){
    if(!points.length||x<points[0].x)return null;
    for(let i=1;i<points.length;i++)if(x<=points[i].x){
      const previous=points[i-1],next=points[i],ratio=(x-previous.x)/(next.x-previous.x||1);
      return {x,y:previous.y+(next.y-previous.y)*ratio};
    }
    return points.at(-1);
  }
  function paint(){
    if(!report||!chart)return;
    const x=chart.left+(chart.right-chart.left)*progress/Math.max(1,lastIndex());
    chart.clip.setAttribute('width',String(x-chart.left+(progress>=lastIndex()?4:2)));
    chart.cursor.setAttribute('x1',String(x));chart.cursor.setAttribute('x2',String(x));
    for(const {points,marker} of chart.lines){
      const point=pointAtX(points,x);marker.style.display=point?'':'none';
      if(point){marker.setAttribute('cx',String(point.x));marker.setAttribute('cy',String(point.y));}
    }
    const index=Math.min(lastIndex(),Math.floor(progress+1e-8)),point=report.series[index];
    seek.value=String(index);date.dateTime=point.date;text(date,point.date);
    seek.setAttribute('aria-valuetext',`${point.date}，第${index+1}个净值点，共${report.series.length}个`);
    text(values,mode==='drawdown'?`策略回撤 ${percent(-point.drawdown)} · 超额回撤 ${percent(point.excessDrawdown===null?null:-point.excessDrawdown)}`:`策略 ${percent(point.nav-1)} · 基准 ${percent(point.benchmarkNav===null?null:point.benchmarkNav-1)} · 超额 ${percent(point.excessNav===null?null:point.excessNav-1)}`);
    container.dataset.playbackIndex=String(index);container.dataset.playbackProgress=progress.toFixed(3);
    chart.svg.setAttribute('aria-label',`${mode==='drawdown'?'回撤':'累计收益'}历史曲线，回放至${point.date}`);
    syncControls();
  }
  function buildChart(){
    // 先在离线DOM内裁切，再挂载，避免完整折线先闪现一帧。
    const template=document.createElement('template');template.innerHTML=createChartSvg(report,mode);
    const svg=template.content.querySelector('svg'),compact=innerWidth<=600;
    if(compact)compactChart(svg,report,mode,compactTitle);
    const paths=[...svg.querySelectorAll('polyline')];
    const firstPoints=paths[0]?.getAttribute('points').trim().split(/\s+/).filter(Boolean).map(p=>p.split(',').map(Number))||[];
    const left=firstPoints[0]?.[0]??76,right=firstPoints.at(-1)?.[0]??left;
    const gridY=[...svg.querySelectorAll('line')].map(line=>Number(line.getAttribute('y1')));
    const top=Math.min(...gridY),bottom=Math.max(...gridY),id=`chart-playback-${++clipSequence}`;
    const defs=svgElement('defs'),clipPath=svgElement('clipPath',{id,clipPathUnits:'userSpaceOnUse'});
    const clip=svgElement('rect',{x:left-2,y:top-3,width:.01,height:bottom-top+6});
    // clip起点比绘图区稍早2px，让第一个数据点的描边保持完整。
    clipPath.append(clip);defs.append(clipPath);svg.prepend(defs);
    const clipped=svgElement('g',{'clip-path':`url(#${id})`,'data-chart-playback-lines':''});
    if(paths.length){paths[0].before(clipped);for(const path of paths)clipped.append(path);}
    const playhead=svgElement('g',{'aria-hidden':'true','pointer-events':'none'});
    const cursor=svgElement('line',{x1:left,x2:left,y1:top,y2:bottom,stroke:'#738599','stroke-width':1,'stroke-dasharray':'4 4'});
    playhead.append(cursor);
    const lines=paths.map(path=>{
      const points=path.getAttribute('points').trim().split(/\s+/).filter(Boolean).map(pair=>{const [x,y]=pair.split(',').map(Number);return {x,y};});
      const marker=svgElement('circle',{r:4,fill:path.getAttribute('stroke'),stroke:'#fff','stroke-width':2});
      playhead.append(marker);return {points,marker};
    });
    svg.append(playhead);chart={svg,clip,cursor,lines,left,right,compact};container.replaceChildren(svg);paint();
  }
  function tick(time){
    animationFrame=null;
    if(!report||!intent||!visible||disposed)return;
    if(lastTime!==null)progress=Math.min(lastIndex(),progress+Math.max(0,time-lastTime)*speed/millisecondsPerDay);
    lastTime=time;
    if(progress>=lastIndex()){intent=false;lastTime=null;}
    paint();if(intent)animationFrame=requestAnimationFrame(tick);
  }
  function updateVisibility(){
    if(report&&chart&&chart.compact!==(innerWidth<=600)){stopFrame();buildChart();}
    visible=intersectsViewport();
    if(!visible||!intent||!report)stopFrame();
    else if(animationFrame===null){lastTime=null;animationFrame=requestAnimationFrame(tick);}
    syncControls();
  }
  function restart(){if(!report)return;stopFrame();progress=0;intent=lastIndex()>0;paint();updateVisibility();}
  function togglePlayback(){
    if(!report)return;
    if(progress>=lastIndex()){restart();return;}
    intent=!intent;stopFrame();paint();updateVisibility();
  }
  function seekDate(){if(!report)return;stopFrame();intent=false;progress=Math.max(0,Math.min(lastIndex(),Number(seek.value)));paint();}
  function changeSpeed(){const allowed=[...speedInput.options].map(option=>Number(option.value)).filter(value=>value>0&&Number.isFinite(value));speed=allowed.includes(Number(speedInput.value))?Number(speedInput.value):1;lastTime=null;}
  function motionChanged(){if(reducedMotion.matches){intent=false;stopFrame();syncControls();}}
  toggle.addEventListener('click',togglePlayback);replay.addEventListener('click',restart);
  seek.addEventListener('input',seekDate);speedInput.addEventListener('change',changeSpeed);
  document.addEventListener('visibilitychange',updateVisibility);
  document.addEventListener('toggle',updateVisibility,true);
  window.addEventListener('resize',updateVisibility);
  reducedMotion.addEventListener('change',motionChanged);
  const observer=new IntersectionObserver(updateVisibility,{threshold:[0,.01]});observer.observe(container);
  syncControls();
  return {
    setReport(result,nextMode='return'){
      if(!Array.isArray(result?.series)||!result.series.length)throw Error('本次结果没有可回放的净值序列');
      stopFrame();report=result;mode=nextMode;progress=!autoPlay||reducedMotion.matches?lastIndex():0;
      intent=autoPlay&&!reducedMotion.matches&&lastIndex()>0;seek.min='0';seek.max=String(lastIndex());
      seek.step='1';controls.hidden=false;buildChart();updateVisibility();
    },
    setMode(nextMode){if(!report||nextMode===mode)return;stopFrame();mode=nextMode;buildChart();updateVisibility();},
    clear(){stopFrame();report=null;chart=null;progress=0;intent=false;container.replaceChildren();delete container.dataset.playbackIndex;delete container.dataset.playbackProgress;controls.hidden=true;syncControls();},
    destroy(){
      disposed=true;stopFrame();observer.disconnect();toggle.removeEventListener('click',togglePlayback);
      replay.removeEventListener('click',restart);seek.removeEventListener('input',seekDate);speedInput.removeEventListener('change',changeSpeed);
      document.removeEventListener('visibilitychange',updateVisibility);document.removeEventListener('toggle',updateVisibility,true);
      window.removeEventListener('resize',updateVisibility);reducedMotion.removeEventListener('change',motionChanged);
    },
  };
}
