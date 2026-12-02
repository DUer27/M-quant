import {spawn} from 'node:child_process';
import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {SNAPSHOT_POLICY,snapshotPhase} from './paper-snapshot.mjs';
import {createCenterPaperFeed} from './paper-center-consumer.mjs';
export function quoteWorker({projectRoot,python,codes}) {
  return new Promise((resolve,reject)=>{const child=spawn(python,[join(projectRoot,'tools/paper_quote_fetch.py'),'--codes',codes.join(',')],{cwd:projectRoot,windowsHide:true,stdio:['ignore','pipe','pipe']});let out='',error='',settled=false;
    const done=(err,value)=>{if(settled)return;settled=true;clearTimeout(timer);err?reject(err):resolve(value);};
    const timer=setTimeout(()=>{child.kill();done(Error('实际报价请求超过8秒，已中止并等待重试'));},8000);timer.unref?.();
    child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');child.stdout.on('data',chunk=>{out+=chunk;if(out.length>2e6){child.kill();done(Error('报价响应超过2MB，未接收'));}});child.stderr.on('data',chunk=>{error=(error+chunk).slice(-1000);});child.on('error',err=>done(err));child.on('close',code=>{try{if(code!==0)throw Error(error||'报价进程未完成');const body=JSON.parse(out);if(body.error)throw Error(body.error);done(null,body);}catch(err){done(err);}});
  });
}
export function createPaperLiveFeed({projectRoot,python,desk,now=()=>new Date(),fetchQuotes, timers=true,marketCenter}={}) {
  if(marketCenter)return createCenterPaperFeed({projectRoot,desk,marketCenter,now});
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
      const batch=await (fetchQuotes||((codes)=>quoteWorker({projectRoot,python,codes})))(state.codes);if(token!==epoch)return {account:desk.status(),feed:status(),cancelled:true};if(id!==desk.status().id){state.running=false;throw Error('采集期间账户已切换，本轮数据未投递');}
      atomic(join(dir,'latest-batch.json'),batch);atomic(join(sampleDir,String(state.rounds%120).padStart(3,'0')+'.json'),{accountId:id,batch});const next=desk.acceptSnapshots({account_id:id,provider:state.provider,batch,calendar:calendar()}),snapshot=next.lastSnapshot;
      const oldTrades=new Set(v.trades.map(t=>t.id));for(const trade of next.trades.filter(t=>!oldTrades.has(t.id)))atomic(join(evidenceDir,trade.id+'.json'),{accountId:id,trade,batch,note:'真实报价的纸面模型估算，不是实际交易所成交证明'});
      const main=batch.providers.find(p=>p.provider===state.provider);state.rounds++;state.accepted+=snapshot.accepted;state.rejected+=snapshot.rejected.length;
      state.lastRound={at:stamp(),durationMs:Date.now()-start,accepted:snapshot.accepted,rejected:snapshot.rejected,sourceTimes:next.quotes.map(q=>({code:q.code,sourceTime:q.sourceTime,ageSeconds:q.sourceTime?Math.round((now()-Date.parse(q.sourceTime))/10)/100:null,deltaVolume:q.deltaVolume,availableVolume:q.availableVolume})),providers:batch.providers.map(p=>({provider:p.provider,requestMs:p.requestMs,error:p.error||null,rows:p.data?.length||0})),phase:snapshot.phase};
      if(!snapshot.accepted&&snapshot.rejected.some(r=>!r.reason.startsWith('重复'))){state.failures++;state.lastError=snapshot.rejected.map(r=>r.code+' '+r.reason).join('；');}else{state.failures=0;state.lastError=null;}
      state.lastAt=stamp();state.notice='报价来自'+state.provider+'，另一来源交叉核对；成交仅为累计量增量1%的保守纸面估计';result={account:next,feed:status()};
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
