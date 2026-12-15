import {financeFields} from './finance-fields.js';

const localDate=()=>new Date(Date.now()+8*3600000).toISOString().slice(0,10);
const formatTime=value=>new Date(value).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
export async function readFundamentals({code,asOf,consumer,fields=Object.keys(financeFields)},fetcher=fetch){
  const query=new URLSearchParams({code,asOf,consumer,fields:fields.join(',')});
  const response=await fetcher('/api/warehouse/read/fundamentals?'+query);
  const data=await response.json();
  if(!response.ok)throw Error(data.error||'财报查询失败');
  return data;
}
export function mountFinanceConsumers(){
  for(const panel of document.querySelectorAll('[data-finance-consumer]')){
    const consumer=panel.dataset.financeConsumer,backtest=consumer==='backtest';
    panel.innerHTML='<div class="share-meta"><strong>财报与指标 · '+(backtest?'回测时点核验':'策略研究')+'</strong><a href="#data-collection/tasks/finance">采集与核验 →</a></div>'+
      '<p>新浪三大财报与东财财务指标 · '+(backtest?'按当日 18:30 的决策时间核对已发布版本。Python 策略可调用 get_fundamentals。':'查看截至所选日期已入库的最新一期财务指标。')+'</p>'+
      '<form class="share-symbol"><label>股票代码 <input name="code" pattern="[036][0-9]{5}" required inputmode="numeric" maxlength="6" value="600000"></label>'+
      '<label>截止日 <input type="date" name="day" required></label><button type="submit">'+(backtest?'核验可用数据':'查询财务指标')+'</button>'+
      (backtest?'<button type="button" data-latest>预览当前入库版本</button>':'')+'</form>'+
      '<div role="status" aria-live="polite"></div><dl hidden></dl>';
    const form=panel.querySelector('form'),{code,day}=form.elements,button=form.querySelector('button');
    const message=panel.querySelector('[role=status]'),list=panel.querySelector('dl');
    day.value=day.max=localDate();
    let seq=0;
    function clear(){seq++;list.replaceChildren();list.hidden=true;message.textContent='';button.disabled=false;}
    form.oninput=clear;
    const latest=panel.querySelector('[data-latest]');
    if(latest){latest.type='submit';latest.formNoValidate=true;}
    form.onsubmit=async event=>{
      event.preventDefault();clear();
      const id=seq,now=new Date().toISOString();
      const cutoff=day.value+(backtest?'T18:30:00+08:00':'T23:59:59.999+08:00');
      const preview=backtest&&event.submitter===latest;
      const asOf=preview||Date.parse(cutoff)>Date.parse(now)?now:cutoff;
      button.disabled=true;message.textContent='正在核对公告日和入库版本…';
      try{
        const result=await readFundamentals({consumer,code:code.value,asOf});
        if(seq!==id)return;
        const row=result.rows[0];
        message.textContent=(preview?'当前预览，不参与历史决策 · ':'截至 '+formatTime(asOf)+' · ')+result.name+' '+row.code+' · 报告期 '+row.reportPeriod+' · 最晚公告日 '+row.publishedAt.slice(0,10)+
          ' · 入库 '+formatTime(row.availableAt)+' · 版本 '+result.sourceVersion.slice(0,8);
        for(const [key,[label,unit]] of Object.entries(financeFields)){
          const title=document.createElement('dt'),value=document.createElement('dd');
          title.textContent=label+'（'+unit+'）';title.title=key;
          const n=row.values[key];
          value.textContent=n==null?'缺失或已隔离':n.toLocaleString('zh-CN',{maximumFractionDigits:8});
          value.title=key;
          const item=document.createElement('div');item.append(title,value);list.append(item);
        }
        list.hidden=false;
      }catch(error){if(seq===id)message.textContent=error.message;}
      finally{if(seq===id)button.disabled=false;}
    };
  }
}
