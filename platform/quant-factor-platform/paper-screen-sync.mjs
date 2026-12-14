import {spawn} from 'node:child_process';
import {readFile,stat} from 'node:fs/promises';
import {join} from 'node:path';

const read=async path=>JSON.parse((await readFile(path,'utf8')).replace(/^\uFEFF/,''));
export function createScreenSync({projectRoot,python,now=()=>new Date(),launch=spawn}){
  const runtime=join(projectRoot,'outputs/live-market-data'),dir=join(runtime,'paper-screen-sync');
  const pub=join(runtime,'paper-market/daily-records.json');
  let checking=false,nextTry=0,lastTarget='',stamp='',target='';
  async function check(){
    if(checking)return;
    checking=true;
    try{
      const file=await stat(pub);
      const version=[file.size,file.mtimeMs,file.ctimeMs].join('/');
      if(version!==stamp){
        const paper=await read(pub);
        if(paper.schema!=='mquant.paper-daily-records.v1'||!/^\d{4}-\d\d-\d\d$/.test(paper.target)||!Object.keys(paper.codes||{}).length)return;
        target=paper.target;
        stamp=version;
      }
      const time=+now(),cutoff=Date.parse(target+'T18:30:00+08:00');
      if(!(time>=cutoff)||target===lastTarget&&time<nextTry)return;
      const latest=await read(join(dir,'manifest.json')).catch(()=>null);
      if(latest?.period?.end>=target&&/^[a-f0-9]{64}$/.test(latest.snapshotId)&&
        await stat(join(dir,'snapshots',latest.snapshotId+'.json')).catch(()=>null))return;
      const core=await read(join(projectRoot,'outputs/core-backtest/latest-snapshot.json')).catch(()=>null);
      if(core?.period?.end>=target)return;
      lastTarget=target;
      nextTry=time+30*60_000;
      const child=launch(python,['-B',join(projectRoot,'tools/sync_paper_screen.py')],{
        cwd:projectRoot,windowsHide:true,stdio:'ignore',timeout:20*60_000,env:{...process.env,PYTHONUTF8:'1'}
      });
      await new Promise((resolve,reject)=>{
        child.once('error',reject);
        child.once('close',code=>code===0?resolve():reject(Error('状态及复权数据同步未完成，保留已核验日期')));
      });
    }catch(e){
      if(e.code!=='ENOENT'||lastTarget)console.warn('[paper-screen-sync]',e.message);
    }finally{checking=false;}
  }
  function schedule(){
    const timer=setInterval(check,60_000);
    timer.unref();
    check();
    return timer;
  }
  return {check,schedule};
}
