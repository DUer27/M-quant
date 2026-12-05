export function mountBacktestResultSave({button,compareButton,status,engine}){
  if(!button||!compareButton||!status)return {reset(){},setReport(){}};
  let report=null,saved=null,revision=0;
  const reportEngine=value=>value?.archiveEngine||engine;
  function reset(){revision++;report=null;saved=null;button.disabled=true;compareButton.disabled=true;status.textContent='实际回测成功完成后，可保存结果并用于以后同区间对比。';}
  function markSaved(record){saved=record;compareButton.disabled=false;status.textContent=`已保存：${record.requestedStart}—${record.requestedEnd}；实际${record.start}—${record.end}，${record.observations}个交易日。可按此区间比较其他已保存回测。`;}
  async function setReport(value){
    reset();if(value?.status!=='succeeded'||!value.runId)return;
    report=value;button.disabled=false;status.textContent='实际回测已完成，可以保存本次结果。';const token=revision;
    try{const response=await fetch('/strategy-backtest-api/database/runs/'+encodeURIComponent(reportEngine(value)+':'+value.runId),{cache:'no-store'});if(response.ok){const record=await response.json();if(token===revision)markSaved(record);}}
    catch{if(token===revision)status.textContent='保存状态暂不可读，可点击“保存回测结果”重试。';}
  }
  button.addEventListener('click',async()=>{
    if(!report)return;const token=revision,runId=report.runId;button.disabled=true;status.textContent='正在保存本次真实回测及区间信息…';
    try{
      const response=await fetch('/strategy-backtest-api/database/save',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({engine:reportEngine(report),runId})});
      const data=await response.json();if(!response.ok)throw Error(data.error||'回测保存失败');if(token!==revision)return;
      markSaved(data);document.dispatchEvent(new Event('backtest-results-updated'));
    }catch(error){if(token===revision)status.textContent='保存失败：'+error.message;}
    finally{if(token===revision)button.disabled=false;}
  });
  compareButton.addEventListener('click',()=>{if(saved)document.dispatchEvent(new CustomEvent('backtest-compare-reference',{detail:{record:saved}}));});
  reset();return {reset,setReport};
}
