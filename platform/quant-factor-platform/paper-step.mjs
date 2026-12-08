import {existsSync,mkdirSync,readFileSync,readdirSync,writeFileSync,renameSync,unlinkSync,openSync,closeSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {prepareCoreConfig,coreFeeRules} from './backtest/core-data.mjs';
import {loadPaperInput} from './backtest/paper-input-service.mjs';
import {dailyStrategySpec} from './backtest/spec.mjs';
import {canonicalJson} from './backtest/contracts.mjs';
import {KLINE_FORMULA_SHA256} from './backtest/kline-factors.mjs';
import {ACCOUNT_ENGINE_VERSION} from './backtest/account-engine.mjs';
import {comparePaperDay} from './paper-backtest.mjs';
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HEX=/^[a-f0-9]{64}$/;
const sha=value=>createHash('sha256').update(typeof value==='string'||Buffer.isBuffer(value)?value:canonicalJson(value)).digest('hex');
const read=file=>JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const fail=(message,status=409)=>{throw Object.assign(Error(message),{status,code:'PAPER_STEP_BLOCKED'});};
const atomic=(file,value)=>{mkdirSync(join(file,'..'),{recursive:true});const temp=file+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(value));renameSync(temp,file);};
const same=(a,b)=>canonicalJson(a)===canonicalJson(b);
export function paperStepCodeHashes(){
  const files=['paper-step-worker.mjs','paper-step.mjs','paper-backtest.mjs',...['core-data.mjs','core-engine.mjs','account-engine.mjs','corporate-actions.mjs','metrics.mjs','contracts.mjs','short-data.mjs','spec.mjs','paper-input-contract.mjs','kline-factors.mjs','factor-availability.mjs','adapters/index.mjs','adapters/core-volume-price.mjs','adapters/kline-confirmation.mjs','adapters/data-access.mjs'].map(file=>'backtest/'+file)];
  return Object.fromEntries(files.map(file=>[file,sha(readFileSync(fileURLToPath(new URL(file,import.meta.url))))]));
}
export function createPaperStep({projectRoot,referenceCatalog,storageRoot=join(projectRoot,'outputs/live-market-data/paper-step'),workerFactory,now=()=>new Date()}={}){
  let active=null;
  const folder=id=>{if(!UUID.test(id||''))fail('逐日执行账户ID无效',400);return join(storageRoot,id);};
  function meta(id){
    const file=join(folder(id),'account.json');if(!existsSync(file))fail('未找到逐日执行账户',404);const account=read(file);
    if(account.schema!=='paper-step.v1'||account.id!==id||!Number.isSafeInteger(account.revision)||account.revision<0||!Number.isSafeInteger(account.cursor)||account.cursor!==account.revision-1||!Array.isArray(account.dates)||account.cursor>=account.dates.length||!HEX.test(account.snapshotId)||prepareCoreConfig(account.config).configHash!==account.configHash)fail('逐日执行账户或配置身份无效');
    return account;
  }
  function trace(account){
    if(!account.revision)return null;if(!HEX.test(account.checkpointHash||''))fail('检查点身份缺失');
    const bytes=readFileSync(join(folder(account.id),'revisions',account.revision+'-'+account.checkpointHash+'.json'));if(sha(bytes)!==account.checkpointHash)fail('检查点SHA不符，保留原账本等待核查');
    const saved=JSON.parse(bytes);if(saved.schema!=='paper-step-checkpoint.v1'||saved.accountId!==account.id||saved.revision!==account.revision||saved.snapshotId!==account.snapshotId||saved.configHash!==account.configHash||saved.frame?.date!==account.dates[account.cursor]||saved.daily?.length!==account.revision||saved.comparisons?.length!==account.revision)fail('检查点与账户日期或输入身份不一致');
    return saved;
  }
  function pending(account){const file=join(folder(account.id),'pending.json');if(!existsSync(file))return null;const value=read(file);if(value.expectedRevision<account.revision)return null;if(value.id!==account.id||value.expectedRevision!==account.revision||!UUID.test(value.requestId)||value.date!==account.dates[account.revision])fail('待执行回执身份无效');return value;}
  function reference(id){
    if(!UUID.test(id||''))fail('参考回测ID无效',400);const base=join(projectRoot,'outputs/core-backtest/runs',id),job=read(join(base,'job.json')),bytes=readFileSync(join(base,'result.json')),report=JSON.parse(bytes);
    if(job.runId!==id||report.runId!==id||job.status!=='succeeded'||report.status!=='succeeded'||job.dataSource!=='paper-daily'||report.provenance?.inputDataSource!=='paper-daily'||!dailyStrategySpec(job.strategyId)||report.strategy?.id!==job.strategyId||job.snapshotId!==report.provenance.snapshotId||job.configHash!==report.configHash||!same(job.config,report.config))fail('逐日执行只接受同版、成功且绑定模拟盘数据档案的两条日线策略回测');
    const prepared=prepareCoreConfig(job.config);if(prepared.configHash!==job.configHash||!report.checks?.cashLedger||!report.checks?.dailyPnlBalance)fail('参考回测配置或账本核验未通过');
    const input=loadPaperInput(projectRoot,job.snapshotId);
    if(report.provenance.formulaSha256!==(job.strategyId==='kline_assisted_confirmation'?KLINE_FORMULA_SHA256:input.snapshot.formula.formulaSha256))fail('参考回测公式版本不同，请重新运行回测');
    const dates=input.snapshot.calendar.filter(date=>date>=job.config.period.start&&date<=job.config.period.end);
    if(!dates.length||dates[0]!==job.config.period.start||dates.at(-1)!==job.config.period.end||job.config.period.start<input.manifest.period.start||job.config.period.end>input.manifest.period.end||!same(dates,report.daily?.map(row=>row.date)))fail('参考回测日期与冻结输入不一致');
    return {job,report,bytes,input,prepared,dates};
  }
  function view(id){
    const account=meta(id),saved=trace(account),operation=pending(account),executing=active?.id===id;
    const compatible=account.runtime===process.versions.v8&&same(account.codeHashes,paperStepCodeHashes());
    const comparison=saved?.comparisons.at(-1);
    return {mode:'checkpoint_daily_execution',id,createdAt:account.createdAt,referenceRunId:account.referenceRunId,strategyName:account.strategyName,
      snapshotId:account.snapshotId,config:account.config,configHash:account.configHash,revision:account.revision,cursor:account.cursor,totalDays:account.dates.length,currentDate:saved?.frame.date||null,
      status:!compatible?'blocked':executing?'executing':account.completed?'completed':operation?'interrupted':'ready',canAdvance:compatible&&!executing&&!account.completed,
      nextDate:account.dates[account.revision]||null,pending:operation?{requestId:operation.requestId,expectedRevision:operation.expectedRevision,date:operation.date}:null,
      error:!compatible?'执行代码或运行时已变化，原账本可读取和导出，恢复须使用原版本':operation?.error||null,
      binding:{snapshotId:account.snapshotId,referenceSha256:account.referenceSha256,codeHashes:account.codeHashes,rulesHash:account.rulesHash,engineVersion:ACCOUNT_ENGINE_VERSION},
      frame:saved?.frame||null,daily:saved?.daily||[],comparison:comparison?{...comparison,checkedDays:account.revision,mismatchedDays:saved.comparisons.filter(row=>!row.matched).length}:null,
      checkpoint:account.revision?{revision:account.revision,date:saved.frame.date,sha256:account.checkpointHash}:null,
      lastCommittedRequestId:account.lastCommittedRequestId||null,boundary:'每次实际执行一个交易日并提交检查点；手动恢复，不自动补跑。仅使用绑定档案的固定区间，尚不接续新的日更版本。'};
  }
  function list(){if(!existsSync(storageRoot))return [];return readdirSync(storageRoot).filter(id=>UUID.test(id)&&existsSync(join(storageRoot,id,'account.json'))).map(id=>{const a=meta(id),p=pending(a);return {id,createdAt:a.createdAt,strategyName:a.strategyName,referenceRunId:a.referenceRunId,status:active?.id===id?'executing':a.completed?'completed':p?'interrupted':'ready',currentDate:a.dates[a.cursor]||null,revision:a.revision,cursor:a.cursor,totalDays:a.dates.length,period:a.config.period,snapshotId:a.snapshotId};}).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));}
  function readiness(){const data=referenceCatalog();return {...data,mode:'checkpoint_daily_execution',references:data.references.filter(row=>row.dataSource==='paper-daily'),accounts:list(),activeAccountId:active?.id||null,boundary:'逐日执行与恢复仅接受模拟盘数据档案回测；旧历史回放账户保留在原模式。'};}
  function begin(body={}){
    if(!body||Object.keys(body).some(key=>!['referenceRunId','requestId'].includes(key))||!UUID.test(body.requestId||''))fail('创建仅接受参考回测和唯一请求ID',400);
    if(existsSync(storageRoot))for(const id of readdirSync(storageRoot).filter(id=>UUID.test(id)&&existsSync(join(storageRoot,id,'account.json')))){const a=meta(id);if(a.requestId===body.requestId){if(a.referenceRunId!==body.referenceRunId)fail('请求ID已绑定其他回测');return view(id);}}
    if(list().length>=100)fail('逐日执行账户数量已达本模块上限');const ref=reference(body.referenceRunId),id=randomUUID(),directory=folder(id);
    const account={schema:'paper-step.v1',id,requestId:body.requestId,referenceRunId:body.referenceRunId,referenceSha256:sha(ref.bytes),createdAt:now().toISOString(),strategyName:dailyStrategySpec(ref.job.strategyId).name,
      config:ref.prepared.config,configHash:ref.prepared.configHash,snapshotId:ref.job.snapshotId,dates:ref.dates,revision:0,cursor:-1,completed:false,codeHashes:paperStepCodeHashes(),runtime:process.versions.v8,
      rulesHash:sha({fees:coreFeeRules(ref.prepared.config),corporateActions:ref.prepared.config.corporateActions}),requests:{}};
    mkdirSync(directory,{recursive:true});writeFileSync(join(directory,'reference-private.json'),ref.bytes);atomic(join(directory,'account.json'),account);return view(id);
  }
  function acquire(id){
    const file=join(folder(id),'execution.lock'),token=randomUUID();
    for(let attempt=0;attempt<2;attempt++)try{const fd=openSync(file,'wx');writeFileSync(fd,JSON.stringify({pid:process.pid,token}));closeSync(fd);return ()=>{if(existsSync(file)&&read(file).token===token)unlinkSync(file);};}
    catch(error){if(error.code!=='EEXIST')throw error;const owner=read(file);if(!Number.isInteger(owner.pid)||owner.pid<=0)fail('执行锁损坏，请保留文件核查');let alive=true;try{process.kill(owner.pid,0);}catch(e){if(e.code==='ESRCH')alive=false;}if(alive)fail('另一个进程正在执行此账户，请稍后刷新');unlinkSync(file);}
    fail('无法取得独立执行锁');
  }
  function advance(body={}){
    if(!body||Object.keys(body).some(key=>!['id','expectedRevision','requestId'].includes(key))||!UUID.test(body.requestId||'')||!Number.isSafeInteger(body.expectedRevision)||body.expectedRevision<0)fail('执行需要账户、版本和稳定请求ID',400);
    const account=meta(body.id),requestHash=sha(body),receipt=account.requests[body.requestId];
    if(receipt){if(receipt.requestHash!==requestHash)fail('请求ID已绑定其他操作');return {...view(body.id),duplicate:true,appliedRevision:receipt.revision};}
    if(account.revision!==body.expectedRevision)fail('账户版本已变化，请刷新后操作');if(account.completed)fail('已执行完固定档案区间');if(active)fail('已有逐日执行任务，请等待完成');
    if(account.runtime!==process.versions.v8||!same(account.codeHashes,paperStepCodeHashes()))fail('执行代码或运行时与账户绑定不符，保留检查点停止续跑');
    const old=pending(account);if(old&&(old.requestId!==body.requestId||old.requestHash!==requestHash))fail('已有未确认操作，请按原请求恢复');
    const input=loadPaperInput(projectRoot,account.snapshotId),saved=trace(account),refBytes=readFileSync(join(folder(account.id),'reference-private.json'));if(sha(refBytes)!==account.referenceSha256)fail('参考回测归档SHA不符');
    const release=acquire(account.id),date=account.dates[account.revision],operation={...body,requestHash,date,startedAt:now().toISOString()};
    let timeout;
    const finishFailure=message=>{clearTimeout(timeout);try{atomic(join(folder(account.id),'pending.json'),{...operation,error:message});}finally{active=null;release();}};
    try{
      atomic(join(folder(account.id),'pending.json'),operation);
      const worker=(workerFactory||((url,options)=>new Worker(url,options)))(new URL('./paper-step-worker.mjs',import.meta.url),{execArgv:[],workerData:{accountId:account.id,snapshotId:account.snapshotId,snapshotFile:input.file,config:account.config,date,checkpoint:saved?.checkpoint||null,codeHashes:account.codeHashes}});
      active={id:account.id,requestId:body.requestId,worker};
      timeout=setTimeout(()=>{if(active?.id===account.id&&active.requestId===body.requestId){finishFailure('当日执行超时，保留上一检查点，可手动恢复');worker.terminate?.();}},60000);
      worker.on('message',event=>{if(active?.id!==account.id||active.requestId!==body.requestId)return;
        try{
          if(event.type==='failure'){finishFailure(event.message);return;}if(event.type!=='result')return;
          const current=meta(account.id);if(current.revision!==account.revision||current.checkpointHash!==account.checkpointHash)fail('提交前账户版本已改变');
          if(event.frame?.date!==date||!same(event.daily?.map(row=>row.date),account.dates.slice(0,account.revision+1))||!same(event.frame.account,event.daily?.at(-1))||event.completed!==(account.revision+1===account.dates.length)||event.frame.fills.some(row=>row.date>date)||event.frame.signals.some(row=>row.date>date)||event.frame.orders.some(row=>row.signalDate>date)||event.frame.events.some(row=>row.date>date))fail('当日状态包含未来记录或日期不完整');
          const comparison=comparePaperDay(event.frame,JSON.parse(refBytes));if(!comparison.matched)fail('当日执行与参考回测对照不一致，保留上一检查点');
          const revision=account.revision+1,payload={schema:'paper-step-checkpoint.v1',accountId:account.id,revision,previousHash:account.checkpointHash||null,snapshotId:account.snapshotId,configHash:account.configHash,
            checkpoint:event.checkpoint,frame:event.frame,daily:event.daily,comparisons:[...(saved?.comparisons||[]),comparison],completed:event.completed};
          const bytes=JSON.stringify(payload),hash=sha(bytes),directory=join(folder(account.id),'revisions');mkdirSync(directory,{recursive:true});const file=join(directory,revision+'-'+hash+'.json');if(!existsSync(file))writeFileSync(file,bytes,{flag:'wx'});
          atomic(join(folder(account.id),'account.json'),{...account,revision,cursor:revision-1,checkpointHash:hash,completed:event.completed,lastCommittedRequestId:body.requestId,
            requests:{...account.requests,[body.requestId]:{requestHash,revision,date}}});
          if(existsSync(join(folder(account.id),'pending.json')))unlinkSync(join(folder(account.id),'pending.json'));clearTimeout(timeout);active=null;release();
        }catch(error){finishFailure(error.message);}
      });
      worker.on('error',error=>{if(active?.id===account.id&&active.requestId===body.requestId)finishFailure(error.message);});worker.on('exit',code=>{if(active?.id===account.id&&active.requestId===body.requestId)finishFailure('当日执行进程退出（'+code+'），可从上一检查点手动恢复');});
    }catch(error){finishFailure(error.message);}
    return view(account.id);
  }
  function chart(id,requestedCode){
    const account=meta(id),saved=trace(account);if(!saved)fail('尚未执行首个交易日');const {snapshot}=loadPaperInput(projectRoot,account.snapshotId),frame=saved.frame;
    const codes=new Set([...(snapshot.memberships[frame.date]?.members||[]).map(row=>row.code.split('.').at(-1)),...frame.account.holdings.map(row=>row.code),...frame.fills.map(row=>row.code),...frame.orders.map(row=>row.code)]);
    const code=requestedCode||frame.account.holdings[0]?.code||[...codes].sort()[0];if(!/^\d{6}$/.test(code||'')||!codes.has(code)||!snapshot.stocks[code])fail('当前执行日没有此股票',400);
    return {accountId:id,revision:account.revision,currentDate:frame.date,snapshotId:account.snapshotId,adjust:'none',source:'逐日执行账户绑定的冻结日K',code,name:snapshot.stocks[code].name,
      bars:snapshot.stocks[code].bars.filter(row=>row.date<=frame.date).slice(-240).map(row=>({date:row.date,open:+row.open,high:+row.high,low:+row.low,close:+row.close,volume:+row.volume,tradestatus:row.tradestatus})),symbols:[...codes].sort().filter(code=>snapshot.stocks[code]).map(code=>({code,name:snapshot.stocks[code].name}))};
  }
  return {readiness,list,begin,view,advance,chart,exportAccount:view};
}
