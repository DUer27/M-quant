import {readFileSync} from 'node:fs';
import {join} from 'node:path';

export function collectionFocus(projectRoot){
  try{
    const cfg=JSON.parse(readFileSync(join(projectRoot,'platform/quant-factor-platform/config/intraday-trial.json'),'utf8').replace(/^\uFEFF/,''));
    return {mode:cfg.automation_sealed?'daily':'balanced',intraday_sealed:cfg.automation_sealed===true,
      reason:cfg.sealed_reason||'当前优先发展日K；分时自动采集暂时封存。'};
  }catch(error){if(error.code==='ENOENT')return {mode:'balanced',intraday_sealed:false};throw error;}
}

export function assertIntradayAutomationOpen(projectRoot){
  const focus=collectionFocus(projectRoot);
  if(focus.intraday_sealed)throw Error(focus.reason+' 需要先解除封存才能启用自动采集。');
}
