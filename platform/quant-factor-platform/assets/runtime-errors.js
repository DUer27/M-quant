const esc=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));

export function runtimeErrorsMarkup(rows){
  return rows.map(row=>{
    const error=row.errorDetails||(typeof row.error==='object'?row.error:null);
    const code=error?.code||row.code||row.status||'EXECUTION_FAILED';
    const message=error?.message||row.reason||(typeof row.error==='string'?row.error:'执行失败');
    return `<li><strong>${esc(row.displayName||row.name)}</strong><br><code>${esc(error?.name||'Error')} [${esc(code)}]: ${esc(message)}</code>${error?.traceback?`<details><summary>查看本次异常堆栈</summary><pre>${esc(error.traceback)}</pre></details>`:''}</li>`;
  }).join('');
}
