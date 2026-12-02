import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {inspectHistoryFile} from './history-catalog-worker.mjs';
import {expectedDailyDate} from './market-data.mjs';

const dayFormatter=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
const fail=(message,status=400)=>Object.assign(Error(message),{status});
const read=(path,fallback)=>existsSync(path)?JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,'')):fallback;
const atomic=(path,data)=>{mkdirSync(join(path,'..'),{recursive:true});const temp=path+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(data,null,2)+'\n','utf8');renameSync(temp,path);};
const defaults=()=>({schema:'history-management.v1',version:1,start:'2009-01-01',end:'2026-12-31'});
export function validateHistoryRange(start,end){
  for(const date of [start,end]){if(typeof date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date+'T00:00:00Z'))||new Date(date+'T00:00:00Z').toISOString().slice(0,10)!==date)throw fail('管理日期必须为有效的YYYY-MM-DD');}
  if(start<'2009-01-01'||end>'2026-12-31'||start>end)throw fail('管理范围须在2009-01-01至2026-12-31之间，起点不能晚于终点');if(!start.endsWith('-01-01')||!end.endsWith('-12-31'))throw fail('管理范围按完整年份保存；未来日期不会计入已发现库存');return {start,end};
}
const publicDataset=dataset=>{const {file,preview,...value}=dataset;return {...value,file_hash:file.sha256,adjust_label:({none:'不复权',qfq:'前复权',hfq:'后复权'})[value.adjust]||'口径未识别'};};
export function createHistoryCatalog({projectRoot,platformRoot,now=()=>new Date(),runtimeDir,roots:customRoots,workerFactory}={}){
  const marketRuntime=runtimeDir||process.env.M_QUANT_MARKET_DATA_DIR||join(projectRoot,'outputs/live-market-data');
  const directory=join(marketRuntime,'history-catalog'),configPath=join(directory,'config.json'),latestPath=join(directory,'latest.json'),jobPath=join(directory,'job.json');
  const roots=customRoots||[{key:'archive-sina-none',label:'2009起新浪原价历史档案',path:join(marketRuntime,'history-archive/daily/sina-none'),format:'csv'},{key:'archive-tencent-none',label:'2009起腾讯原价历史档案',path:join(marketRuntime,'history-archive/daily/tencent-none'),format:'csv'},{key:'live-daily',label:'日线采集缓存',path:join(marketRuntime,'cache'),format:'csv'},{key:'legacy-daily',label:'既有全A历史档案',path:join(projectRoot,'outputs/sources/akshare/raw/a_share_daily'),format:'csv'},{key:'minute-cache',label:'盘中分钟候选缓存',path:join(marketRuntime,'intraday-trial/minute-cache'),format:'json'}];
  let audit=read(latestPath,null),job=read(jobPath,{state:'not_started',processed:0,total:0,message:'尚未检查本机库存。先选择范围，再检查已有真实文件。'}),worker=null,lastSaved=0;
  if(job.state==='running')job={...job,state:'interrupted',message:'上次库存检查已中断；保留此前完成的清单，请重新检查。'};
  const config=()=>{const value=read(configPath,defaults());validateHistoryRange(value.start,value.end);return value;};
  const library=()=>read(join(platformRoot,'config/stock-library.json'),{version:null,stocks:[]});
  function cutoff(){
    const primary=read(join(marketRuntime,'calendar.json'),{dates:[]}).dates||[],backfill=read(join(marketRuntime,'history-backfill/calendar.json'),{dates:[]}).dates||[];
    const dates=backfill.length&&(!primary.length||backfill.at(-1)>primary.at(-1))?backfill:primary,today=dayFormatter.format(now());
    const confirmed=expectedDailyDate(dates,now(),'16:30');return {end:[config().end,today,confirmed||today].sort()[0],note:confirmed?`按已结束交易日 ${confirmed} 限制；年度完整性另行核验`:'交易日历尚未完整接入；仅按北京时间当前日期限制，不能证明交易日覆盖完整'};
  }
  function filtered(params){
    const cfg=config(),year=params.get('year')||'all',frequency=params.get('frequency')||'all',adjust=params.get('adjust')||'all',q=(params.get('q')||'').trim();
    if(year!=='all'&&!/^(2009|201\d|202[0-6])$/.test(year))throw fail('年份须为2009—2026或all');if(!['all','1d','1m'].includes(frequency)||!['all','none','qfq','hfq'].includes(adjust)||q.length>60)throw fail('筛选条件无效');
    return (audit?.datasets||[]).filter(row=>row.last_date>=cfg.start&&row.first_date<=cfg.end&&(year==='all'||year>=cfg.start.slice(0,4)&&year<=cfg.end.slice(0,4)&&row.years[year])&&(frequency==='all'||row.frequency===frequency)&&(adjust==='all'||row.adjust===adjust)&&(!q||`${row.code} ${row.name}`.includes(q))).map(row=>({...row,range_rows:Object.entries(row.years).filter(([y])=>y>=cfg.start.slice(0,4)&&y<=cfg.end.slice(0,4)).reduce((sum,[,n])=>sum+n,0),filtered_rows:year==='all'?undefined:row.years[year]}));
  }
  function status(params=new URLSearchParams()){
    const cfg=config(),limit=25,rawPage=params.get('page')||'1';if(!/^\d{1,6}$/.test(rawPage)||Number(rawPage)<1)throw fail('页码无效');const rows=filtered(params),pages=Math.max(1,Math.ceil(rows.length/limit)),page=Math.min(Number(rawPage),pages);
    const all=filtered(new URLSearchParams()),end=cutoff(),years=[];
    for(let year=2009;year<=2026;year++){const selected=String(year)>=cfg.start.slice(0,4)&&String(year)<=cfg.end.slice(0,4),inYear=selected?all.filter(row=>row.years[year]):[];years.push({year,rows:inYear.reduce((sum,row)=>sum+row.years[year],0),stocks:new Set(inYear.map(row=>row.code)).size,state:!selected?'outside_target':inYear.length?'observed':audit?'not_observed':'not_checked',complete:false});}
    return {schema:'history-catalog.v1',config:cfg,effective_end:end.end,cutoff_note:end.note,summary:{stocks:new Set(all.map(row=>row.code)).size,rows:all.reduce((sum,row)=>sum+row.range_rows,0),datasets:all.length,backtest_eligible:false},years,datasets:rows.slice((page-1)*limit,page*limit).map(publicDataset),page,pages,total:rows.length,
      audit:audit?{id:audit.id,started_at:audit.started_at,completed_at:audit.completed_at,scope:audit.scope,files:audit.total,errors:audit.errors,excluded:audit.excluded||[],config_version:audit.config_version,pool_version:audit.pool_version,scope_changed:audit.pool_version!==library().version}:null,
      job:{...job},requirements:[{label:'日线历史行情',status:all.some(row=>row.frequency==='1d')?'已有库存，完整性待核验':'本次尚未建档'},{label:'历史分钟行情',status:all.some(row=>row.frequency==='1m')?'存在候选，闭合与历史深度待核验':'本次未发现已建档分钟记录'},{label:'历史成分与证券状态',status:'待接入当时有效的成分、上市退市、ST与停牌证据'},{label:'交易日历与疑似缺口',status:'按本次股票范围核验；未把无记录直接认定为漏数'},{label:'成交价格与公司行动',status:'原始价格、分红送转及复权因子待联合核验'},{label:'正式回测准入',status:'未放行；库存检查不运行策略、不产生收益'}],
      storage:{description:'平台统一管理，本机持久保存；原始文件按来源与口径隔离。',catalog_path:directory},note:`${audit?`最近完成清单 ${audit.completed_at}；范围：${audit.scope==='local'?'本机已存文件':'当次管理库日线股票'}。`:'尚无已完成的库存检查。'}2009—2026仅为管理目标，不代表完整覆盖。`};
  }
  function assertVersion(expected){if(expected!==config().version)throw fail('管理范围版本已变化，请刷新后重试',409);}
  function configure(body){assertVersion(body.expected_version);if(worker)throw fail('库存检查进行中，请完成或停止后修改范围',409);const range=validateHistoryRange(body.start,body.end);const next={...config(),...range,version:config().version+1,updated_at:now().toISOString()};atomic(configPath,next);return {message:'管理范围已保存；没有启动联网下载，也未更改原有采集股票池。',config:next};}
  function start(body){
    assertVersion(body.expected_version);if(worker)throw fail('已有库存检查正在运行',409);if(!['managed','local'].includes(body.scope))throw fail('检查范围无效');
    const pool=library(),codes=body.scope==='managed'?pool.stocks.filter(stock=>stock.daily).map(stock=>stock.code):null;if(codes&&!codes.length)throw fail('管理库没有启用日线的股票，请先设置股票池');
    const excludedCodes=(read(join(marketRuntime,'history-backfill/universe.json'),{}).excluded_stocks||[]).filter(stock=>stock.exclusion?.type==='convertible_bond').map(stock=>stock.code);
    const id=randomUUID(),cfg=config(),data={roots,codes,excludedCodes,cutoff:cutoff().end,names:Object.fromEntries(pool.stocks.map(stock=>[stock.code,stock.name]))};
    job={id,state:'running',scope:body.scope,processed:0,total:0,started_at:now().toISOString(),message:'正在检查本机真实文件，不联网、不修改行情。'};atomic(jobPath,job);
    let current;try{current=workerFactory?workerFactory(data):new Worker(new URL('./history-catalog-worker.mjs',import.meta.url),{workerData:data});}catch(error){job={...job,state:'failed',message:'检查进程启动失败：'+error.message};atomic(jobPath,job);throw fail(job.message,500);}worker=current;
    const finish=(state,message)=>{job={...job,state,message,finished_at:now().toISOString()};atomic(jobPath,job);worker=null;};
    current.on('message',event=>{
      if(worker!==current)return;
      try{
        if(event.type==='progress'){job={...job,...event.value};if(Date.now()-lastSaved>700){atomic(jobPath,job);lastSaved=Date.now();}}
        else if(event.type==='result'){
          const {datasets,errors,processed,total,excluded=[]}=event.value;
          const receipt={schema:'history-catalog-audit.v1',id,scope:body.scope,config_version:cfg.version,pool_version:pool.version,started_at:job.started_at,completed_at:now().toISOString(),cutoff:data.cutoff,total,processed,errors,excluded,datasets};
          atomic(join(directory,'audits',id+'.json'),receipt);atomic(latestPath,receipt);audit=receipt;job={...job,processed,total};finish('completed',`库存检查完成：${total}个文件、${datasets.length}个数据集、${errors.length}项文件/目录问题。记录未自动放行回测；年度无记录仅表示本次范围未发现。`);
        }else if(event.type==='error')finish('failed','库存检查失败：'+event.message+'；保留此前完成的清单。');
      }catch(error){finish('failed','清单保存失败：'+error.message);}
    });
    current.on('error',error=>{if(worker===current)finish('failed','工作进程失败：'+error.message);});
    current.on('exit',code=>{if(worker===current)finish('failed',`库存检查中断（${code}）；保留此前完成清单。`);});
    return {accepted:true,id,message:'本机库存检查已开始，可在页面查看真实进度。'};
  }
  async function cancel(){if(!worker)return {message:'当前没有运行中的库存检查。'};const current=worker;worker=null;job={...job,state:'cancelled',finished_at:now().toISOString(),message:'本次检查已停止；此前完成清单和原始行情均保留。'};atomic(jobPath,job);await current.terminate();return {message:job.message};}
  async function preview(params){
    const id=params.get('id'),year=params.get('year')||'all';if(year!=='all'&&!/^(2009|201\d|202[0-6])$/.test(year))throw fail('预览年份无效');const row=audit?.datasets.find(row=>row.id===id);if(!row)throw fail('数据集不在最近完成清单中，请重新检查',404);
    const root=roots.find(root=>root.key===row.file.root_key);if(!root||!/^\d{6}\.(csv|json)$/.test(row.file.filename))throw fail('清单数据位置无效');
    let result;try{result=await inspectHistoryFile({...row.file,location_label:root.label,path:join(root.path,row.file.filename)},{cutoff:audit.cutoff,previewId:id,previewYear:year});}catch(error){throw fail('源文件无法按清单版本读取：'+error.message,409);}
    const current=result.find(item=>item.id===id);if(!current||current.file.sha256!==row.file.sha256)throw fail('源文件已变化，请重新检查库存后预览',409);
    return {code:row.code,name:row.name,columns:['time','open','high','low','close','volume','amount','source','adjust'],rows:current.preview,note:'保留来源数值及口径；记录通过基础格式检查仍不代表正式回测准入。',backtest_eligible:false};
  }
  function exportData(params){const view=status(params);return {schema:'history-coverage-export.v1',generated_at:now().toISOString(),config:view.config,effective_end:view.effective_end,cutoff_note:view.cutoff_note,audit:view.audit,years:view.years,filters:Object.fromEntries(params),datasets:filtered(params).map(publicDataset),requirements:view.requirements,backtest_eligible:false};}
  return {status,configure,start,cancel,preview,exportData};
}
