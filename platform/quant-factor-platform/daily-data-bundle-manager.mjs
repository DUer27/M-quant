import {Worker} from 'node:worker_threads';
import {readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {readDailyCompletion} from './daily-completion.mjs';
import {durableWrite} from './daily-data-bundle.mjs';
const read=(file,fallback=null)=>{try{return JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));}catch{return fallback;}};
export function createDailyBundleManager({projectRoot,bundleDirectory=join(projectRoot,'data-bundles/paper-unified-history/daily'),now=()=>new Date(),workerFactory=(url,options)=>new Worker(url,options)}={}){
  const runtime=join(projectRoot,'outputs/live-market-data'),statusFile=join(runtime,'daily-bundle/archive-status.json');let active=null,retryAt=0;
  const save=data=>durableWrite(statusFile,JSON.stringify(data));
  function sync(){
    if(active||now().getTime()<retryAt||read(join(projectRoot,'platform/quant-factor-platform/config/all-market-data.json'),{}).daily_bundle_auto_archive===false)return false;
    const completed=readDailyCompletion(runtime);if(!completed)return false;
    const pointer=read(join(bundleDirectory,'latest.json')),saved=read(statusFile);
    if(pointer?.source_run_id===completed.run_id&&saved?.state==='saved'&&saved.snapshot_id===pointer.snapshot_id&&existsSync(join(bundleDirectory,pointer.manifest||'missing')))return false;
    const prior=saved?.state==='saved'?saved:saved?.last_saved;
    save({state:'building',source_run_id:completed.run_id,target:completed.checked_date,started_at:now().toISOString(),last_saved:prior||null});
    let worker=null;
    const failure=message=>{if(active!==worker)return;active=null;retryAt=now().getTime()+300000;save({state:'failed',message,failed_at:now().toISOString(),last_saved:prior||null});};
    try{worker=workerFactory(new URL('./daily-data-bundle-worker.mjs',import.meta.url),{workerData:{projectRoot,bundleDirectory}});active=worker;
      worker.on('message',event=>{if(active!==worker)return;if(event.type==='progress')save({state:'building',source_run_id:completed.run_id,target:completed.checked_date,progress:event.progress,last_saved:prior||null});
        else if(event.type==='result'){active=null;save(event.result);}else if(event.type==='failure')failure(event.message);});
      worker.on('error',error=>failure(error.message));worker.on('exit',code=>failure('日K自动归档进程退出（'+code+'），上次数据包保留'));
      return true;
    }catch(error){if(!worker)worker=active;failure(error.message);return false;}
  }
  function schedule(){const safe=()=>{try{sync();}catch(error){console.error('[daily-bundle]',error.message);}};const first=setTimeout(safe,5000),timer=setInterval(safe,30000);first.unref();timer.unref();return()=>{clearTimeout(first);clearInterval(timer);};}
  return {sync,schedule,isBuilding:()=>active!==null,status:()=>read(statusFile)};
}
