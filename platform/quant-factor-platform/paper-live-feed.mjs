import {spawn} from 'node:child_process';
import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {SNAPSHOT_POLICY,snapshotPhase} from './paper-snapshot.mjs';
import {createQuoteRouter} from './paper-quote-router.mjs';
import {createCenterPaperFeed} from './paper-center-consumer.mjs';
// Large universes exceed Windows' command line limit. Use stdin for a single
// request, without replaying a failed or cancelled fetch through another path.
export function quoteWorker({projectRoot,python,codes,signal,batchSize=100,onlyProvider}) {
  return new Promise((resolve,reject)=>{
    if(!Array.isArray(codes)||codes.length<1||codes.length>10000||
       codes.some(code=>typeof code!=='string'||!/^\d{6}$/.test(code))||new Set(codes).size!==codes.length)
      throw Error('报价请求需要 1—10000 个不重复的六位证券代码');
    const cancelled=()=>Object.assign(Error('行情请求已取消'),{name:'AbortError',code:'ABORT_ERR'});
    if(signal?.aborted)throw cancelled();
    const useInput=codes.length>200;
    const args=useInput?['--stdin']:['--codes',codes.join(',')];
    if(onlyProvider!==undefined){
      if(!['sina','tencent','eastmoney'].includes(onlyProvider))throw Error('未知报价来源');
      args.push('--only-provider',onlyProvider);
    }
    if(!Number.isInteger(batchSize)||batchSize<1||batchSize>200)throw Error('HTTP 每批数量需为 1—200');
    if(batchSize!==100)args.push('--batch-size',String(batchSize));
    const child=spawn(python,[join(projectRoot,'tools/paper_quote_fetch.py'),...args],{
      cwd:projectRoot,windowsHide:true,stdio:[useInput?'pipe':'ignore','pipe','pipe']
    });
    // The two providers run in parallel. Each can take up to 6 s per 100 codes.
    const timeoutMs=8000*Math.ceil(codes.length/Math.min(batchSize,100));
    const maxBytes=Math.max(2*1024*1024,codes.length*8192);
    let size=0,stderr='',settled=false,stopReason=null;
    const chunks=[];
    function finish(err,value){
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      signal?.removeEventListener('abort',abort);
      if(err)reject(err);else resolve(value);
    }
    function stop(err){
      if(settled||stopReason)return;
      // Wait for close so a subsequent request cannot overlap the cancelled worker.
      stopReason=err;
      if(child.exitCode===null&&!child.killed)child.kill('SIGKILL');
    }
    const abort=()=>stop(cancelled());
    const timer=setTimeout(()=>stop(Error('实际报价请求超过'+timeoutMs/1000+'秒，已中止')),timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort',abort,{once:true});
    child.once('error',err=>finish(stopReason||err));
    child.stdout.on('error',stop);
    child.stderr.on('error',stop);
    child.stdout.on('data',chunk=>{
      if(settled||stopReason)return;
      size+=chunk.length;
      if(size>maxBytes)return stop(Error('报价响应超过安全容量，未接收'));
      chunks.push(chunk);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-1000);});
    child.once('close',code=>{
      if(settled)return;
      if(stopReason)return finish(stopReason);
      try{
        const out=Buffer.concat(chunks,size).toString('utf8');
        if(code!==0)throw Error(stderr.trim()||out.slice(0,500)||'报价进程未完成');
        const body=JSON.parse(out);
        if(body.error)throw Error(body.error);
        finish(null,body);
      }catch(err){finish(err);}
    });
    if(useInput){
      child.stdin.on('error',stop);
      child.stdin.end(JSON.stringify(codes)+'\n');
    }
  });
}
// One router per service, so account polls share provider cooldowns with the center.
export function createPaperQuoteFetcher({projectRoot,python,now}) {
  return createQuoteRouter({now,fetchProvider:(codes,options)=>quoteWorker({projectRoot,python,codes,...options})});
}
export function createPaperLiveFeed({projectRoot,python,desk,now=()=>new Date(),fetchQuotes, timers=true,marketCenter}={}) {
  if(marketCenter)return createCenterPaperFeed({projectRoot,desk,marketCenter,now});
  const requestQuotes=fetchQuotes||createPaperQuoteFetcher({projectRoot,python,now});
  const dir=join(projectRoot,'outputs/live-market-data/paper-real-feed');mkdirSync(dir,{recursive:true});const sampleDir=join(dir,'samples'),evidenceDir=join(dir,'trade-evidence');mkdirSync(sampleDir,{recursive:true});mkdirSync(evidenceDir,{recursive:true});const file=join(dir,'feed-state.json');
  const atomic=(path,data)=>{const tmp=path+'.'+randomUUID()+'.tmp';writeFileSync(tmp,JSON.stringify(data,null,2));renameSync(tmp,path);};
  const read=path=>JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));let saved=null;try{if(existsSync(file))saved=read(file);}catch{}
  let state={schema:'paper.live-feed.v1',running:false,accountId:saved?.accountId||null,provider:saved?.provider||'sina',codes:saved?.codes||[],intervalMs:3000,effectiveIntervalMs:3000,failures:0,rounds:0,accepted:0,rejected:0,lastAt:null,lastError:null,lastRound:null,history:[],revision:(saved?.revision||0)+1,notice:saved?.running?'服务重启后真实报价采集已暂停，请核对账户后开启':'真实报价尚未开始；与原数据采集开关独立',brokerExecutionAllowed:false};let active=false,timer=null,epoch=0,closed=false;
  const stamp=()=>now().toISOString(),save=()=>atomic(file,state),status=()=>({...structuredClone(state),active,nextAt:timer?state.nextAt:null,calendarCoverage:calendar().at(-1)||null});
  const calendar=()=>{try{return read(join(projectRoot,'outputs/live-market-data/calendar.json')).dates||[];}catch{return[];}};
  function guard(body,provider=state.provider){const v=desk.status();if(!v.available||body.account_id!==v.id||body.expected_revision!==v.revision)throw Error('账户已变化，请刷新后操作采集');if(v.executionPolicy!==SNAPSHOT_POLICY||v.sourceBinding!==`external.public-snapshot.${provider}.v1`)throw Error('当前账户未绑定该实际报价模型');return v;}
  function later(){if(!state.running||closed||!timers)return;const delay=state.deferMs||state.effectiveIntervalMs;state.nextAt=new Date(now().getTime()+delay).toISOString();timer=setTimeout(()=>{timer=null;cycle().catch(()=>{});},delay);timer.unref?.();}
  async function cycle(){if(active)throw Error('真实报价正在获取，请等待本轮结束');if(closed)throw Error('采集服务已关闭');const token=epoch,id=state.accountId,start=Date.now();active=true;let result;
    try{const v=desk.status();if(v.id!==id||v.sourceBinding!==`external.public-snapshot.${state.provider}.v1`){state.running=false;throw Error('账户已切换，采集自动暂停；未向新账户投递旧报价');}
      const phase=snapshotPhase(stamp(),calendar());
      if(state.running&&phase==='break'){state.deferMs=Math.min(60000,Math.max(1000,Date.parse(stamp().slice(0,10)+'T05:00:00Z')-now().getTime()));state.notice='午间休市，暂停发出报价请求；DAY挂单保留，13:00后恢复获取并重建量基线';state.lastRound={at:stamp(),phase,waiting:true,accepted:0};return {account:v,feed:status()};}state.deferMs=null;
      if(state.running&&phase==='closed'){state.running=false;desk.action({action:'market-close',account_id:v.id,expected_revision:v.revision,request_id:'session-end-'+randomUUID()});state.notice='当前不在已知交易日或连续报价会话中，自动采集暂停';return status();}
      const batch=await requestQuotes(state.codes);if(token!==epoch)return {account:desk.status(),feed:status(),cancelled:true};if(id!==desk.status().id){state.running=false;throw Error('采集期间账户已切换，本轮数据未投递');}
      atomic(join(dir,'latest-batch.json'),batch);atomic(join(sampleDir,String(state.rounds%120).padStart(3,'0')+'.json'),{accountId:id,batch});const next=desk.acceptSnapshots({account_id:id,provider:state.provider,batch,calendar:calendar()}),snapshot=next.lastSnapshot;
      const oldTrades=new Set(v.trades.map(t=>t.id));for(const trade of next.trades.filter(t=>!oldTrades.has(t.id)))atomic(join(evidenceDir,trade.id+'.json'),{accountId:id,trade,batch,note:'真实报价的纸面模型估算，不是实际交易所成交证明'});
      state.rounds++;state.accepted+=snapshot.accepted;state.rejected+=snapshot.rejected.length;
      state.lastRound={at:stamp(),durationMs:Date.now()-start,accepted:snapshot.accepted,rejected:snapshot.rejected,sourceTimes:next.quotes.map(q=>({code:q.code,sourceTime:q.sourceTime,ageSeconds:q.sourceTime?Math.round((now()-Date.parse(q.sourceTime))/10)/100:null,deltaVolume:q.deltaVolume,availableVolume:q.availableVolume})),providers:batch.providers.map(p=>({provider:p.provider,requestMs:p.requestMs,error:p.error||null,rows:p.data?.length||0})),phase:snapshot.phase};
      if(!snapshot.accepted&&snapshot.rejected.some(r=>!r.reason.startsWith('重复'))){state.failures++;state.lastError=snapshot.rejected.map(r=>r.code+' '+r.reason).join('；');}else{state.failures=0;state.lastError=null;}
      state.lastAt=stamp();state.notice='新浪和腾讯优先，缺源时由东方财富补位。两路报价通过核验后才可模拟成交。';result={account:next,feed:status()};
    }catch(error){state.failures++;state.lastError=error.message;state.lastAt=stamp();state.lastRound={at:state.lastAt,durationMs:Date.now()-start,accepted:0,error:error.message};}
    finally{active=false;state.effectiveIntervalMs=Math.min(60000,state.intervalMs*2**Math.min(state.failures,5));state.history.push(state.lastRound||{at:stamp(),accepted:0});state.history=state.history.slice(-120);state.revision++;save();later();}
    return {account:desk.status(),feed:status(),...(result?{}:{error:state.lastError})};
  }
  function setup(body){if(!['sina','tencent'].includes(body.provider))throw Error('请选择新浪或腾讯实际报价');const v=guard(body,body.provider);state.provider=body.provider;state.accountId=v.id;state.codes=v.quotes.map(q=>q.code);}
  async function once(body){if(active||state.running)throw Error('已有实际报价任务，请先暂停自动采集');setup(body);return cycle();}
  function start(body){if(active||state.running)throw Error('实际报价采集已在运行');setup(body);if(snapshotPhase(stamp(),calendar())!=='continuous')throw Error('当前不在已知交易日的连续交易时段；可用获取一次检查来源');state.running=true;state.failures=0;state.effectiveIntervalMs=state.intervalMs;state.notice='真实报价自动采集已开启，关闭网页后本地服务仍运行；服务重启会暂停';state.revision++;save();if(timers){timer=setTimeout(()=>{timer=null;cycle().catch(()=>{});},0);timer.unref?.();}return status();}
  function pause(){epoch++;state.running=false;if(timer)clearTimeout(timer);timer=null;state.nextAt=null;state.notice='真实报价自动采集已暂停；已有报价、持仓和订单保留';state.revision++;save();return status();}
  save();return {status,start,pause,once,cycle,dispose(){closed=true;pause();},report:()=>{const path=join(dir,'selfcheck.json');return existsSync(path)?read(path):{ok:false,message:'实际数据实测尚未完成'};}};
}
