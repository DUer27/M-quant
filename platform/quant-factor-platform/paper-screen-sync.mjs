import {spawn} from 'node:child_process';
import {readFile,stat} from 'node:fs/promises';
import {readFileSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {readSupplement,screenDirectory,syncFingerprint} from './paper-screen-reference.mjs';

const read=async path=>JSON.parse((await readFile(path,'utf8')).replace(/^\uFEFF/,''));
const fingerprint=path=>{try{const s=statSync(path);return [s.size,s.mtimeMs,s.ctimeMs];}catch{return null;}};

// Cache only the verified summary. Reading the collection overview never starts a download.
function csi500Summary(projectRoot){
  const file=join(screenDirectory(projectRoot,'csi500'),'status.json');
  let key,summary;
  return publishedThrough=>{
    const nextKey=JSON.stringify(syncFingerprint(projectRoot,fingerprint,'csi500'));
    if(nextKey!==key){
      key=nextKey;
      try{
        const data=readSupplement(projectRoot,'csi500');
        summary={};
        if(data){
          const {memberships,period,stocks,benchmark}=data.snapshot;
          const members=memberships[period.end].members;
          const states=members.map(m=>stocks[m.code.slice(3)].bars.find(b=>b.date===period.end));
          summary={through:period.end,start:period.start,sessions:Object.keys(memberships).length,
            members:members.length,securities:Object.keys(stocks).length,benchmarkDays:benchmark.rows.length,
            suspended:states.filter(row=>row.tradestatus==='0').length,st:states.filter(row=>row.isST==='1').length};
        }
      }catch{summary={invalid:true};}
    }
    let worker={};
    try{worker=JSON.parse(readFileSync(file,'utf8'));}catch{}
    const state=summary.invalid?'invalid':summary.through&&summary.through===publishedThrough?'ready':
      worker.state==='collecting'?'collecting':worker.state==='failed'?'failed':'waiting';
    return {...summary,state,processed:worker.processed,total:worker.total,target:publishedThrough};
  };
}

export function createScreenSync({projectRoot,python,now=()=>new Date(),launch=spawn}){
  const pub=join(projectRoot,'outputs/live-market-data/paper-market/daily-records.json');
  const retries=new Map(),status=csi500Summary(projectRoot);
  let checking=false,stamp='',target='';
  async function sync(universe){
    const time=+now(),retry=retries.get(universe);
    if(retry?.target===target&&time<retry.nextTry)return;
    if(universe==='csi500'){
      if(status(target).through>=target)return;
    }else{
      const dir=screenDirectory(projectRoot,universe);
      const latest=await read(join(dir,'manifest.json')).catch(()=>null);
      if(latest?.period?.end>=target&&/^[a-f0-9]{64}$/.test(latest.snapshotId)&&
        await stat(join(dir,'snapshots',latest.snapshotId+'.json')).catch(()=>null))return;
      const core=await read(join(projectRoot,'outputs/core-backtest/latest-snapshot.json')).catch(()=>null);
      if(core?.period?.end>=target)return;
    }
    retries.set(universe,{target,nextTry:time+30*60_000});
    const child=launch(python,['-B',join(projectRoot,'tools/sync_paper_screen.py'),'--universe',universe],{
      cwd:projectRoot,windowsHide:true,stdio:'ignore',timeout:20*60_000,env:{...process.env,PYTHONUTF8:'1'}
    });
    await new Promise((resolve,reject)=>{
      child.once('error',reject);
      child.once('close',code=>code===0?resolve():reject(Error('状态及复权数据同步未完成，保留已核验日期')));
    });
  }
  async function check(){
    if(checking)return;
    checking=true;
    try{
      const file=await stat(pub);
      const version=[file.size,file.mtimeMs,file.ctimeMs].join('/');
      if(version!==stamp){
        const paper=await read(pub);
        if(paper.schema!=='mquant.paper-daily-records.v1'||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(paper.target)||!Object.keys(paper.codes||{}).length)return;
        target=paper.target;
        stamp=version;
      }
      if(!(+now()>=Date.parse(target+'T18:30:00+08:00')))return;
      // Share the Baostock worker budget but isolate publication and retries per index.
      for(const universe of ['csi300','csi500']){
        try{await sync(universe);}catch(e){console.warn('[paper-screen-sync]',universe,e.message);}
      }
    }catch(e){
      if(e.code!=='ENOENT')console.warn('[paper-screen-sync]',e.message);
    }finally{checking=false;}
  }
  function schedule(){
    const timer=setInterval(check,60_000);
    timer.unref();
    check();
    return timer;
  }
  return {check,schedule,status};
}
