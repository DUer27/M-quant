import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,readdirSync,readFileSync} from 'node:fs';
import {join,relative} from 'node:path';
import {calculateBacktestMetrics} from './metrics.mjs';
import {METRIC_DEFINITIONS} from './spec.mjs';
import {RESULTS_SCHEMA,RESULTS_SCHEMA_VERSION} from './results-schema.mjs';

const ENGINES={core:'项目策略',annual:'连续年度策略',short:'独立验证策略'};
const FOLDERS={core:'core-backtest',annual:'long-backtest',short:'short-backtest'};
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const fail=(message,status=400)=>Object.assign(Error(message),{status});
const json=value=>JSON.stringify(value);
const hash=value=>createHash('sha256').update(typeof value==='string'?value:json(value)).digest('hex');
const finite=value=>typeof value==='number'&&Number.isFinite(value);
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
const validDate=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
const normalizeId=id=>{if(typeof id!=='string'||!(/^(core|annual|short):/.test(id))||!UUID.test(id.split(':')[1])||id.split(':').length!==2)throw fail('回测记录ID无效');return id;};
const parse=JSON.parse;
const SUMMARY_COLUMNS='id,engine,run_id,strategy_id,strategy_name,strategy_version,variant,universe_id,benchmark_id,benchmark_type,start_date,end_date,base_date,requested_start,requested_end,observations,initial_cash,currency,created_at,finished_at,archived_at,snapshot_id,config_hash,comparison_key,report_hash,artifact_dir,metrics_json,availability_json,'
  +"json_extract(provenance_json, '$.fractionalAllocation') AS fractional_json";

function inputs(report){
  const daily=report.daily.map((p,i)=>{
    const row={...p};
    if(report.statistics?.riskFree?.mode==='daily_input'){
      const point=report.series?.[i+1];
      if(point?.date!==p.date||!finite(point.riskFreeReturn))throw fail('逐日无风险收益缺失，无法复算归档指标',409);
      row.riskFreeReturn=point.riskFreeReturn;
    }
    return row;
  });
  // 日频输入已保留逐日无风险收益；指标引擎的参数层仍使用固定利率配置。
  const statistics=structuredClone(report.statistics||report.config?.statistics||{});
  if(statistics.riskFree?.mode==='daily_input')statistics.riskFree={mode:'constant_annual',annualRate:0};
  return {daily,statistics};
}

function periodKey(date,grain){
  if(grain==='full')return '全区间';
  if(grain==='year')return date.slice(0,4);
  if(grain==='month')return date.slice(0,7);
  return String(Math.floor(Number(date.slice(0,4))/10)*10)+'年代';
}

function bounds(key,grain){
  if(grain==='year')return [key+'-01-01',key+'-12-31'];
  if(grain==='decade'){const year=Number(key.slice(0,4));return [year+'-01-01',(year+9)+'-12-31'];}
  if(grain==='month')return [key+'-01',new Date(Date.UTC(Number(key.slice(0,4)),Number(key.slice(5,7)),0)).toISOString().slice(0,10)];
  return [null,null];
}

function calculateSlice(report,daily,statistics,first,last,grain,key,requestedBounds){
  const initial=first===0?report.initial:daily[first-1],rows=daily.slice(first,last+1);
  const closedPositions=Array.isArray(report.closedPositions)&&report.closedPositions.every(p=>validDate(p.exitDate))?report.closedPositions.filter(p=>p.exitDate>=rows[0].date&&p.exitDate<=rows.at(-1).date):undefined;
  const result=calculateBacktestMetrics({initial,daily:rows,closedPositions,frequency:'1d'},statistics);
  const requestedStart=report.config?.period?.start||report.config?.start||report.actualRange.start;
  const requestedEnd=report.config?.period?.end||report.config?.end||report.actualRange.end;
  const [nominalStart,nominalEnd]=requestedBounds||bounds(key,grain);
  return {grain,period:key,start:rows[0].date,end:rows.at(-1).date,baseDate:initial.date,observations:rows.length,
    partial:!!nominalStart&&(requestedStart>nominalStart||requestedEnd<nominalEnd),metrics:result.metrics,metricAvailability:result.metricAvailability};
}

function buildPeriods(report,daily,statistics){
  const all={grain:'full',period:'全区间',start:report.actualRange.start,end:report.actualRange.end,baseDate:report.initial.date,
    observations:report.observations,partial:false,metrics:report.metrics,metricAvailability:report.metricAvailability};
  const periods=[all];
  for(const grain of ['year','month','decade']){
    let start=0;
    for(let i=1;i<=daily.length;i++)if(i===daily.length||periodKey(daily[i].date,grain)!==periodKey(daily[start].date,grain)){
      periods.push(calculateSlice(report,daily,statistics,start,i-1,grain,periodKey(daily[start].date,grain)));start=i;
    }
  }
  return periods;
}

function summary(row){
  return {id:row.id,runId:row.run_id,engine:row.engine,engineLabel:ENGINES[row.engine],validationOnly:row.engine==='short',
    strategyId:row.strategy_id,strategyName:row.strategy_name,strategyVersion:row.strategy_version,variant:row.variant,
    universeId:row.universe_id,benchmarkId:row.benchmark_id,benchmarkType:row.benchmark_type,
    start:row.start_date,end:row.end_date,baseDate:row.base_date,requestedStart:row.requested_start,requestedEnd:row.requested_end,
    observations:row.observations,initialCash:row.initial_cash,currency:row.currency,createdAt:row.created_at,finishedAt:row.finished_at,archivedAt:row.archived_at,
    snapshotId:row.snapshot_id,configHash:row.config_hash,comparisonKey:row.comparison_key,reportHash:row.report_hash,artifactDir:row.artifact_dir,
    fractionalAllocation:row.fractional_json?parse(row.fractional_json):(row.provenance_json?parse(row.provenance_json).fractionalAllocation??null:null),
    metrics:parse(row.metrics_json),metricAvailability:parse(row.availability_json)};
}

function periodRow(row){return {grain:row.grain,period:row.period,start:row.start_date,end:row.end_date,baseDate:row.base_date,
  observations:row.observations,partial:!!row.partial,metrics:parse(row.metrics_json),metricAvailability:parse(row.availability_json)};}

export function createResultsDatabase({projectRoot,now=()=>new Date()}={}){
  const directory=join(projectRoot,'outputs/backtest-database');mkdirSync(directory,{recursive:true});
  const file=join(directory,'results.sqlite');let db=new DatabaseSync(file),closed=false;
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;');
  const version=db.prepare('PRAGMA user_version').get().user_version;
  if(version>RESULTS_SCHEMA_VERSION){db.close();throw fail('回测结果数据库版本高于当前程序，停止打开以保留原数据',409);}
  db.exec('BEGIN IMMEDIATE');
  try{db.exec(RESULTS_SCHEMA);db.prepare('INSERT OR IGNORE INTO result_meta VALUES (?,?)').run('schema','mquant-backtest-results.v1');db.exec('PRAGMA user_version='+RESULTS_SCHEMA_VERSION);db.exec('COMMIT');}
  catch(e){db.exec('ROLLBACK');db.close();throw e;}
  let lastSync=null;
  const getRow=id=>{normalizeId(id);const row=db.prepare('SELECT * FROM backtest_runs WHERE id=?').get(id);if(!row)throw fail('未找到回测归档记录',404);return row;};

  function archive(engine,job,report){
    if(!Object.hasOwn(ENGINES,engine)||!UUID.test(job?.runId||'')||job.status!=='succeeded'||report?.status!=='succeeded'||job.runId!==report.runId)throw fail('只归档成功完成的真实回测任务',409);
    if(!job.config||hash(canonical(job.config))!==hash(canonical(report.config)))throw fail('报告参数与提交任务不一致',409);
    if((job.strategyId&&job.strategyId!==report.strategy?.id)||(job.config.strategy?.id&&job.config.strategy.id!==report.strategy?.id)||(job.config.strategyId&&job.config.strategyId!==report.strategy?.id))throw fail('报告策略与提交任务不一致',409);
    if(job.configHash&&job.configHash!==report.configHash)throw fail('报告参数指纹与任务不一致',409);
    if((job.dataSource==='paper-daily')!==(report.provenance?.inputDataSource==='paper-daily'))throw fail('报告行情来源与任务不一致',409);
    for(const key of ['strategySnapshotSha256','executionConfigHash','publishedDefinitionSha256'])if(job[key]&&job[key]!==report.provenance?.[key])throw fail('组合策略报告来源指纹与任务不一致：'+key,409);
    const id=engine+':'+job.runId,reportHash=hash(report),old=db.prepare('SELECT report_hash FROM backtest_runs WHERE id=?').get(id);
    if(old){if(old.report_hash!==reportHash)throw fail('相同运行ID的报告已变化，保留原归档并拒绝覆盖：'+id,409);return {id,added:false};}
    if(report.provenance?.source!=='strategy_execution'||!report.strategy?.id||!report.strategy?.name||!Array.isArray(report.daily)||!report.initial)throw fail('缺少策略执行来源、日净值或起始基点，不能作为真实回测归档',409);
    for(const key of ['cashLedger','portfolioValuation','realizedAndOpenPnl','nonnegativeCash','allSignalsBeforeFills'])if(report.checks?.[key]!==true)throw fail('账户核验未通过：'+key,409);
    if(Object.values(report.checks).some(v=>v===false))throw fail('报告包含失败核验，不能归档成功业绩',409);
    if(!/^[a-f0-9]{64}$/.test(report.provenance.snapshotId||'')||job.snapshotId!==report.provenance.snapshotId)throw fail('回测快照标识缺失或与任务不一致',409);
    if(!report.daily.length||report.observations!==report.daily.length||report.actualRange?.start!==report.daily[0].date||report.actualRange?.end!==report.daily.at(-1).date)throw fail('回测实际区间与日净值不一致',409);
    const {daily,statistics}=inputs(report);
    const calculated=calculateBacktestMetrics({initial:report.initial,daily,closedPositions:report.closedPositions,frequency:'1d'},statistics);
    for(const {id:key}of METRIC_DEFINITIONS){
      const value=report.metrics?.[key];
      if(value===undefined||!(value===null||finite(value)||(key==='max_drawdown_interval'&&typeof value==='object')))throw fail('回测指标缺失或无效：'+key,409);
      const expected=calculated.metrics[key];
      if(typeof expected==='number'&&(typeof value!=='number'||Math.abs(value-expected)>1e-8*Math.max(1,Math.abs(expected))))throw fail('报告指标与日净值复算不符：'+key,409);
      if(expected===null&&value!==null)throw fail('报告将不可计算指标记为数值：'+key,409);
      if(key==='max_drawdown_interval'&&json(canonical(expected))!==json(canonical(value)))throw fail('最大回撤区间与日净值不一致',409);
      if(report.metricAvailability?.[key]?.status!==(value===null?'unavailable':'available'))throw fail('指标可用状态与报告数值不一致：'+key,409);
    }
    const config=report.config||{},initialCash=config.account?.initialCash??config.initialCash;
    if(!finite(initialCash)||initialCash<=0)throw fail('报告缺少有效初始资金',409);
    const snapshot=report.provenance.snapshotId;
    const comparison={engine,strategy:{id:report.strategy.id,version:config.strategy?.version||report.strategy.version||report.provenance.strategyAdapter?.version||'未声明',variant:report.strategy.variant||report.provenance.variant||'未声明'},
      ...(report.provenance.inputDataSource==='paper-daily'?{inputDataSource:'paper-daily',paperInputSnapshotId:snapshot}:{}),
      config:Object.fromEntries(Object.entries(config).filter(([k])=>!['period','start','end'].includes(k))),statistics:report.statistics,feeRules:report.feeRules,
      formula:report.provenance.formulaSha256,engineVersion:report.engineVersion,calculationVersion:report.calculationVersion,
      executionModel:report.provenance.executionModel,ruleVersion:report.provenance.ruleVersion,
      codeHashes:Object.fromEntries(Object.entries(report.provenance.codeHashes||{}).filter(([k])=>/(engine|metrics|adapters\/|market-rules|corporate-actions)/.test(k)))};
    const createdAt=report.createdAt||job.createdAt,finishedAt=report.finishedAt||job.finishedAt;
    if(!Number.isFinite(Date.parse(createdAt))||!Number.isFinite(Date.parse(finishedAt)))throw fail('回测创建或完成时间缺失',409);
    const periods=buildPeriods(report,daily,statistics);
    const values={id,engine,run_id:job.runId,strategy_id:report.strategy.id,strategy_name:report.strategy.name,strategy_version:comparison.strategy.version,variant:comparison.strategy.variant,
      universe_id:config.universe?.id||(engine==='short'?'fixed_validation_pool':'未声明'),benchmark_id:config.benchmark?.id||(engine==='short'?'000300.XSHG':'未声明'),benchmark_type:config.benchmark?.returnType||(engine==='short'?'price':'未声明'),
      start_date:report.actualRange.start,end_date:report.actualRange.end,base_date:report.initial.date,requested_start:config.period?.start||config.start||report.actualRange.start,
      requested_end:config.period?.end||config.end||report.actualRange.end,observations:report.observations,initial_cash:initialCash,currency:config.account?.currency||'CNY',
      created_at:createdAt,finished_at:finishedAt,archived_at:now().toISOString(),snapshot_id:snapshot,config_hash:report.configHash||hash(canonical(config)),comparison_key:hash(canonical(comparison)),
      report_hash:reportHash,artifact_dir:relative(projectRoot,join(projectRoot,'outputs',FOLDERS[engine],'runs',job.runId)).replaceAll('\\','/'),
      metrics_json:json(report.metrics),availability_json:json(report.metricAvailability||calculated.metricAvailability),config_json:json(config),provenance_json:json(report.provenance),fees_json:json(report.fees||{}),report_json:json(report)};
    db.exec('BEGIN IMMEDIATE');
    try{
      const keys=Object.keys(values);db.prepare(`INSERT INTO backtest_runs (${keys.join(',')}) VALUES (${keys.map(()=>'?').join(',')})`).run(...Object.values(values));
      const point=db.prepare('INSERT INTO daily_equity VALUES (?,?,?,?,?,?,?,?,?,?)');
      [report.initial,...daily].forEach((p,i)=>point.run(id,i,p.date,i===0?1:0,p.nav,p.benchmarkNav??null,p.equity??null,p.cash??null,p.marketValue??null,calculated.series[i].drawdown));
      const period=db.prepare('INSERT INTO period_metrics VALUES (?,?,?,?,?,?,?,?,?,?)');
      for(const p of periods)period.run(id,p.grain,p.period,p.start,p.end,p.baseDate,p.observations,p.partial?1:0,json(p.metrics),json(p.metricAvailability));
      db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e;}
    return {id,added:true};
  }

  function sync(){
    const result={scanned:0,added:0,existing:0,skipped:0,rejected:0,errors:[],finishedAt:null};
    for(const [engine,folder]of Object.entries(FOLDERS)){
      const runs=join(projectRoot,'outputs',folder,'runs');if(!existsSync(runs))continue;
      for(const entry of readdirSync(runs,{withFileTypes:true})){
        if(!entry.isDirectory()||!UUID.test(entry.name))continue;
        result.scanned++;
        try{
          const jobPath=join(runs,entry.name,'job.json');
          if(!existsSync(jobPath)){result.skipped++;continue;}
          const job=parse(readFileSync(jobPath,'utf8'));
          if(job.status!=='succeeded'){result.skipped++;continue;}
          if(job.runId!==entry.name)throw fail('任务ID与归档目录不一致',409);
          const saved=archive(engine,job,parse(readFileSync(join(runs,entry.name,'result.json'),'utf8')));
          result[saved.added?'added':'existing']++;
        }catch(e){result.rejected++;result.errors.push({engine,runId:entry.name,message:e.message});}
      }
    }
    result.finishedAt=now().toISOString();lastSync=result;
    db.prepare('INSERT OR REPLACE INTO result_meta VALUES (?,?)').run('last_sync',json(result));
    return result;
  }

  function overview(){
    const aggregate=db.prepare('SELECT COUNT(*) AS runs,COUNT(DISTINCT strategy_id) AS strategies,MIN(start_date) AS start,MAX(end_date) AS end FROM backtest_runs').get();
    const years=db.prepare("SELECT DISTINCT period FROM period_metrics WHERE grain='year' ORDER BY period").all().map(r=>r.period);
    const strategies=db.prepare('SELECT strategy_id AS id,strategy_name AS name,engine,COUNT(*) AS runs FROM backtest_runs GROUP BY strategy_id,strategy_name,engine ORDER BY strategy_name,engine').all();
    const saved=lastSync||parse(db.prepare("SELECT value FROM result_meta WHERE key='last_sync'").get()?.value||'null');
    return {schema:'mquant-backtest-results.v1',file:'outputs/backtest-database/results.sqlite',...aggregate,years,strategies,lastSync:saved,metrics:METRIC_DEFINITIONS,
      note:'仅保存成功执行且通过账户核验的回测；验证策略单独标识。分年、分年代为已有净值切片，不代表重新运行策略。'};
  }

  function list(options={}){
    const conditions=[],values=[];
    if(options.engine&&options.engine!=='all'){
      if(options.engine==='project')conditions.push("engine IN ('core','annual')");
      else {if(!Object.hasOwn(ENGINES,options.engine))throw fail('回测类别无效');conditions.push('engine=?');values.push(options.engine);}
    }
    if(options.strategyId){if(typeof options.strategyId!=='string'||options.strategyId.length>200)throw fail('策略筛选无效');conditions.push('strategy_id=?');values.push(options.strategyId);}
    for(const key of ['startYear','endYear'])if(options[key]!==undefined&&options[key]!==''){
      const year=Number(options[key]);if(!Number.isInteger(year)||year<1900||year>9999)throw fail('年份筛选无效');
      conditions.push(key==='startYear'?'end_date>=?':'start_date<=?');values.push(String(year)+(key==='startYear'?'-01-01':'-12-31'));
    }
    if(options.startYear&&options.endYear&&Number(options.startYear)>Number(options.endYear))throw fail('开始年份不能晚于结束年份');
    const limit=Number(options.limit??20),offset=Number(options.offset??0);
    if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isInteger(offset)||offset<0||offset>1_000_000)throw fail('分页参数无效');
    const where=conditions.length?' WHERE '+conditions.join(' AND '):'';
    const total=db.prepare('SELECT COUNT(*) AS n FROM backtest_runs'+where).get(...values).n;
    const rows=db.prepare('SELECT '+SUMMARY_COLUMNS+' FROM backtest_runs'+where+' ORDER BY finished_at DESC,id LIMIT ? OFFSET ?').all(...values,limit,offset).map(summary);
    return {runs:rows,total,limit,offset};
  }

  function detail(id){const row=getRow(id),report=parse(row.report_json);return {...summary(row),fractionalAllocation:report.corporateActions?.fractionalAllocation??report.provenance?.fractionalAllocation??null,config:parse(row.config_json),provenance:parse(row.provenance_json),fees:parse(row.fees_json),checks:report.checks,
    periods:db.prepare('SELECT * FROM period_metrics WHERE result_id=? ORDER BY grain,period').all(id).map(periodRow)};}

  function saveCompleted(input={}){
    if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['engine','runId'].includes(k)))throw fail('保存回测仅接受engine和runId');
    const {engine,runId}=input;
    if(!Object.hasOwn(FOLDERS,engine)||!UUID.test(runId||''))throw fail('回测类别或运行ID无效');
    const directory=join(projectRoot,'outputs',FOLDERS[engine],'runs',runId),jobPath=join(directory,'job.json');
    if(!existsSync(jobPath))throw fail('未找到实际回测任务',404);
    const job=parse(readFileSync(jobPath,'utf8'));
    if(job.runId!==runId||job.status!=='succeeded')throw fail('只有成功完成的实际回测才能保存用于对比',409);
    const report=parse(readFileSync(join(directory,'result.json'),'utf8')),saved=archive(engine,job,report);
    return {...summary(getRow(saved.id)),saved:true,alreadySaved:!saved.added};
  }

  function periodIdentity(id){
    const row=getRow(id),initial=parse(row.report_json).initial;
    const dates=db.prepare('SELECT date,is_initial FROM daily_equity WHERE result_id=? ORDER BY sequence').all(id);
    const identity={requestedStart:row.requested_start,requestedEnd:row.requested_end,start:row.start_date,end:row.end_date,
      baseDate:row.base_date,initialTime:initial.time||null,observations:row.observations,calendarHash:hash(dates)};
    return {referenceId:id,...identity,signature:hash(canonical(identity))};
  }

  function findSamePeriod({referenceId,strategyId,engine='project'}={}){
    if(typeof strategyId!=='string'||!strategyId||strategyId.length>200)throw fail('策略ID无效');
    const reference=periodIdentity(referenceId),conditions=['strategy_id=?','requested_start=?','requested_end=?','start_date=?','end_date=?','base_date=?','observations=?'];
    const values=[strategyId,reference.requestedStart,reference.requestedEnd,reference.start,reference.end,reference.baseDate,reference.observations];
    if(engine==='project')conditions.push("engine IN ('core','annual')");
    else if(engine!=='all'){if(!Object.hasOwn(ENGINES,engine))throw fail('回测类别无效');conditions.push('engine=?');values.push(engine);}
    const candidates=db.prepare('SELECT '+SUMMARY_COLUMNS+' FROM backtest_runs WHERE '+conditions.join(' AND ')+' ORDER BY finished_at DESC,id').all(...values);
    return candidates.map(summary).find(candidate=>periodIdentity(candidate.id).signature===reference.signature)||null;
  }

  function compare(input={}, {allowEmpty=false}={}){
    if(!input||typeof input!=='object'||Array.isArray(input))throw fail('对比参数必须为对象');
    const {ids,groupBy='year',start,end}=input;
    if(!Array.isArray(ids)||ids.length<(allowEmpty?0:1)||ids.length>10||new Set(ids).size!==ids.length)throw fail('请选择1—10条不重复的回测记录');
    if(!['full','year','month','decade','custom'].includes(groupBy))throw fail('对比分组无效');
    if(groupBy==='custom'&&(!validDate(start)||!validDate(end)||start>end))throw fail('自定义区间必须为有效的开始和结束日期');
    const reports=ids.map(getRow),rows=[],warnings=[];
    if(new Set(reports.map(r=>r.comparison_key)).size>1)warnings.push('所选回测的策略、股票池、参数、费用、统计口径或代码版本存在差异；请结合详情判断可比性。');
    if(reports.some(r=>r.engine==='short'))warnings.push('包含独立验证策略，其固定名单存在事后选样偏差，不能作为项目策略业绩。');
    for(const row of reports){
      const info=summary(row);let periods;
      if(groupBy==='custom'){
        const report=parse(row.report_json),{daily,statistics}=inputs(report);
        const first=daily.findIndex(p=>p.date>=start&&p.date<=end);
        if(first<0){warnings.push(`${row.strategy_name}（${row.run_id.slice(0,8)}）在该区间没有记录，未补零。`);continue;}
        let last=first;while(last+1<daily.length&&daily[last+1].date<=end)last++;
        periods=[calculateSlice(report,daily,statistics,first,last,'custom',start+'—'+end,[start,end])];
      }else periods=db.prepare('SELECT * FROM period_metrics WHERE result_id=? AND grain=? ORDER BY period').all(row.id,groupBy).map(periodRow);
      for(const period of periods)rows.push({...info,...period});
    }
    if(rows.some(r=>r.partial))warnings.push('存在不足完整所选区间的记录，已标注“部分区间”；展示实际交易日期和样本数。');
    const ranges=new Map();for(const row of rows){if(!ranges.has(row.period))ranges.set(row.period,new Set());ranges.get(row.period).add(row.start+':'+row.end+':'+row.observations);}
    if([...ranges.values()].some(set=>set.size>1))warnings.push('同一分组下存在不同实际交易区间或交易日数，收益不能直接视为同窗比较。');
    if(rows.some(r=>r.observations<252))warnings.push('少于252个交易日的年化指标是公式外推，不能据此推断长期回报。');
    rows.sort((a,b)=>a.period.localeCompare(b.period)||a.strategyName.localeCompare(b.strategyName)||a.id.localeCompare(b.id));
    return {groupBy,rows,warnings:[...new Set(warnings)],metrics:METRIC_DEFINITIONS,
      note:'区间收益由该区间前一个已保存净值基点计算；最大回撤在该区间重新计算。已平仓胜率按区间内退出的完整持仓周期统计，盈亏可能跨越区间起点。各次运行独立展示，不拼接净值、不相加年度收益。'};
  }
  // 每次同步操作结束即释放连接，避免Windows上库文件被长期锁定；嵌套归档共享事务连接。
  db.close();db=null;
  const connected=operation=>(...args)=>{
    if(closed)throw fail('回测结果数据库连接已关闭',503);
    const ownsConnection=!db;
    if(ownsConnection){db=new DatabaseSync(file);db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');}
    try{return operation(...args);}
    finally{if(ownsConnection){db.close();db=null;}}
  };
  return {file,archive:connected(archive),saveCompleted:connected(saveCompleted),periodIdentity:connected(periodIdentity),findSamePeriod:connected(findSamePeriod),sync:connected(sync),overview:connected(overview),list:connected(list),detail:connected(detail),compare:connected(compare),
    report:connected(id=>parse(getRow(id).report_json)),close:()=>{closed=true;if(db){db.close();db=null;}}};
}
