import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createPaperIntraday} from './paper-intraday.mjs';
import {snapshotPhase} from './paper-snapshot.mjs';
import {nextTradingStart} from './intraday-trial.mjs';

const read=path=>JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
const fingerprint=account=>createHash('sha256').update(JSON.stringify({id:account.id,source:account.sourceBinding,setup:account.accountSetup,codes:account.quotes.map(q=>q.code).sort()})).digest('hex');

// Minute observations and quote execution are independent lanes. Never synthesize ticks from bars.
export function createPaperCollectionLink({projectRoot,python,desk,marketCenter,feed,trader,now=()=>new Date(),timers=true,fetchMinute}={}){
  const dir=join(projectRoot,'outputs/live-market-data/paper-collection-link'),file=join(dir,'controller.json');
  mkdirSync(dir,{recursive:true});let saved=null,storageProblem=null;
  try{if(existsSync(file)){saved=read(file);if(saved?.schema!=='paper.collection-link.v1')throw Error('schema');}}
  catch{storageProblem='联动控制文件损坏，原文件已保留；自动联动被阻断';}
  const lane=createPaperIntraday({projectRoot,python,now,fetchMinute,accountScoped:true});
  let state={schema:'paper.collection-link.v1',enabled:false,phase:'paused',accountId:saved?.accountId||null,strategyId:saved?.strategyId||null,codes:saved?.codes||[],provider:saved?.provider||null,minSignalIntervalMs:30000,minuteIntervalMs:60000,minuteConcurrency:4,lastMinuteAt:null,nextMinuteAt:null,lastRound:null,observations:{},lastError:storageProblem,notice:'账户联动未开启；重启后默认暂停',brokerExecutionAllowed:false};
  let generation=0,binding=null,aborter=null,minuteTask=null,timer=null,disposed=false;
  const calendar=()=>{try{return read(join(projectRoot,'outputs/live-market-data/calendar.json')).dates||[];}catch{return[];}};
  const save=()=>{if(storageProblem)return;const temp=file+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(state,null,2));renameSync(temp,file);};
  const stamp=()=>now().toISOString();
  function status(){
    const observations=Object.fromEntries(Object.entries(state.observations).map(([code,row])=>{const ageSeconds=row.sourceTime?(+now()-Date.parse(row.sourceTime))/1000:null;return [code,{...structuredClone(row),ageSeconds,fresh:row.fresh&&ageSeconds>=0&&ageSeconds<=180&&+now()-Date.parse(row.receivedAt)<=90000}];}));
    return {...structuredClone(state),observations,active:!!minuteTask,storageProblem,nextOpenAt:state.enabled&&state.phase==='waiting'?nextTradingStart(now(),calendar()):null,
      quoteIntervalMs:3000,note:'分钟K线每60秒调度一次，4路并发；约3秒双源快照用于纸面撮合。实际间隔受源延迟与退避影响，分钟闭合未验证。'};
  }
  function stopOwnedConsumers(reason){
    if(trader.status().accountId===state.accountId&&trader.status().running)trader.pause(reason);
    if(feed.status().accountId===state.accountId&&feed.status().running)feed.pause();
    const center=marketCenter.status();
    if(center.collection.scope==='paper-account'&&!center.consumers.length)marketCenter.pause();
  }
  function pause(reason='账户联动已暂停，停止分钟采集与新增策略执行'){
    generation++;state.enabled=false;state.phase='paused';state.nextMinuteAt=null;aborter?.abort();aborter=null;
    stopOwnedConsumers(reason);state.notice=reason;save();return status();
  }
  function guard(body){
    if(disposed||storageProblem)throw Error(storageProblem||'联动服务已关闭');
    trader.check(body);const account=desk.status(),profile=account.accountSetup,codes=account.quotes.map(q=>q.code);
    if(!profile||!['platform','market-screen'].includes(profile.sourceKind))throw Error('请先从平台策略或市场筛选结果创建实际报价账户');
    if(!codes.length||codes.length>50||new Set(codes).size!==codes.length||codes.some(c=>!/^(00|30|60)\d{4}$/.test(c)))throw Error('联动股票池需要1—50只已适配的沪深股票');
    if(profile.targets.length!==codes.length||profile.targets.some(t=>!codes.includes(t.symbol)))throw Error('账户股票池与绑定策略目标不一致，请重新分析');
    const dates=calendar();if(!dates.length||dates[0]>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(now())||(!nextTradingStart(now(),dates)&&snapshotPhase(stamp(),dates)!=='continuous'))throw Error('交易日历未覆盖下一次开盘，不能安排自动联动');
    return {account,codes};
  }
  function start(body){
    const {account,codes}=guard(body);
    if(state.enabled){if(state.accountId===account.id&&state.strategyId===body.strategy_id)return status();throw Error('已有联动任务，请先暂停');}
    const f=feed.status(),t=trader.status();
    if(f.running||t.running)throw Error('请先暂停单独运行的行情接收或策略执行，再开启联动');
    generation++;binding=fingerprint(account);
    state={...state,enabled:true,phase:'waiting',accountId:account.id,strategyId:body.strategy_id,provider:body.provider||account.sourceBinding.split('.')[2],codes,minSignalIntervalMs:body.min_signal_interval_ms||30000,lastMinuteAt:null,nextMinuteAt:null,lastRound:null,observations:{},lastError:null,notice:'已绑定策略账户股票池，等待已知连续交易时段'};
    save();tick();return status();
  }
  function activate(){
    const account=desk.status();
    try{trader.startWithFeed({account_id:account.id,expected_revision:account.revision,provider:state.provider,strategy_id:state.strategyId,min_signal_interval_ms:state.minSignalIntervalMs,paper_collection:true},feed);}
    catch(error){stopOwnedConsumers('联动启动失败');throw error;}
    state.phase='running';state.nextMinuteAt=stamp();state.notice='策略股票池已联动：分钟观察采集与双源快照模拟执行分别运行；委托仍需策略准入和当日有效信号';save();
  }
  function minuteFresh(value){return !!value?.data&&value.state!=='failed'&&!value.error&&value.ageSeconds>=0&&value.ageSeconds<=180&&+now()-Date.parse(value.data.receivedAt)<=90000;}
  async function collect(token,signal){
    const codes=[...state.codes],results={},started=+now();let index=0;
    const cancelled=()=>signal.aborted||generation!==token||!state.enabled;
    async function worker(){
      while(index<codes.length&&!cancelled()){
        if(snapshotPhase(stamp(),calendar())!=='continuous'||fingerprint(desk.status())!==binding)return;
        const code=codes[index++];let best=null;const attempts=[];
        for(const provider of ['sina','eastmoney']){
          if(cancelled())return;
          try{const value=await lane.refresh(code,provider,{signal});if(cancelled())return;
            attempts.push({provider,state:value.state,error:value.error||(!minuteFresh(value)?'分钟数据缺失或源时间滞后':null)});
            if(!best||minuteFresh(value)||value.data&&(!best.data||value.data.sourceTime>best.data.sourceTime))best=value;
            if(minuteFresh(value))break;
          }catch(error){attempts.push({provider,error:error.message});}
        }
        if(cancelled())return;
        results[code]={code,provider:best?.provider||null,sourceTime:best?.data?.sourceTime||null,receivedAt:best?.data?.receivedAt||null,rows:best?.data?.rows?.length||0,ageSeconds:best?.ageSeconds??null,fresh:minuteFresh(best),closureVerified:false,attempts};
      }
    }
    await Promise.all(Array.from({length:Math.min(4,codes.length)},worker));
    if(cancelled())return;
    if(fingerprint(desk.status())!==binding){pause('账户或策略配置已变化，停止旧股票池采集');return;}
    state.observations=results;state.lastMinuteAt=stamp();state.lastRound={at:stamp(),durationMs:+now()-started,requested:codes.length,completed:Object.keys(results).length,fresh:Object.values(results).filter(r=>r.fresh).length};
    state.lastError=state.lastRound.fresh===codes.length?null:'部分分钟源缺失或滞后；不填补、不转成秒级报价，详见逐股状态';
    // Slow rounds never overlap or accumulate. Show the effective next time.
    state.nextMinuteAt=new Date(Math.max(started+60000,+now()+1000)).toISOString();save();
  }
  function tick(){
    if(!state.enabled||disposed)return status();
    try{
      const account=desk.status();if(!account.available||fingerprint(account)!==binding){pause('账户或策略配置已变化，联动已停止；新账户需重新开启');return status();}
      if(account.halted||!account.integrity?.ok){pause('账户风控或账本状态异常，联动已停止');return status();}
      const phase=snapshotPhase(stamp(),calendar());
      if(state.phase==='waiting'){
        if(phase!=='continuous'){if(!nextTradingStart(now(),calendar()))pause('交易日历未覆盖下一次开盘，联动已暂停');return status();}
        activate();
      }
      if(phase==='closed'){pause('本次交易会话结束，联动已暂停；下一交易日需重新开启');return status();}
      if(!marketCenter.status().collection.running||!feed.status().running||!trader.status().running){pause('行情或策略接收已停止，联动同步暂停');return status();}
      if(phase==='break'||minuteTask||+now()<Date.parse(state.nextMinuteAt))return status();
      const token=generation;aborter=new AbortController();const signal=aborter.signal;
      minuteTask=collect(token,signal).catch(error=>{if(token===generation){state.lastError=error.message;pause('分钟采集异常，联动暂停：'+error.message);}}).finally(()=>{minuteTask=null;});
    }catch(error){state.lastError=error.message;pause('联动暂停：'+error.message);}
    return status();
  }
  function minute(code){
    if(desk.status().id!==state.accountId||!state.codes.includes(code))throw Error('股票不在当前联动账户股票池');
    const values=['sina','eastmoney'].map(provider=>lane.status(code,provider));
    return {code,accountId:state.accountId,observations:values,note:'分钟观察数据，未验证闭合；不能作为逐笔报价或替代原策略复权日线'};
  }
  if(timers){timer=setInterval(tick,1000);timer.unref?.();}
  save();return {status,start,pause,tick,minute,async drain(){await minuteTask;return status();},dispose(){if(disposed)return;pause('服务关闭，联动已暂停');disposed=true;if(timer)clearInterval(timer);}};
}
