// 使用平台同一年度引擎和结果归档器，执行完整历史全A；不调用受登录保护的HTTP接口。
import {readFileSync,writeFileSync,mkdirSync,renameSync,existsSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
import {openLongDataset,prepareLongConfig,LONG_DEFAULT_CONFIG} from '../platform/quant-factor-platform/backtest/long-data.mjs';
import {runLongBacktest} from '../platform/quant-factor-platform/backtest/long-engine.mjs';
import {createResultsDatabase} from '../platform/quant-factor-platform/backtest/results-database.mjs';
import {csvText,createChartSvg} from '../platform/quant-factor-platform/assets/data-backtest-io.js';

const projectRoot=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const root=join(projectRoot,'outputs/long-backtest'),pipeline=join(root,'pipeline');
const read=path=>JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
const hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
const atomic=(path,value)=>{mkdirSync(dirname(path),{recursive:true});const temp=path+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(value,null,2));renameSync(temp,path);};
const runId=randomUUID(),directory=join(root,'runs',runId),jobPath=join(directory,'job.json');
const args=process.argv.slice(2);
if(args.length&&(args.length!==2||args[0]!=='--fractional-share-policy'))throw Error('仅接受--fractional-share-policy block|floor_with_audit');
const fractionalSharePolicy=args[1]??LONG_DEFAULT_CONFIG.corporateActions.fractionalSharePolicy;
const prepared=prepareLongConfig({period:{start:'2023-01-01',end:'2025-12-31',endPolicy:'explicit'},universe:{id:'all_a',minListedTradingDays:126},corporateActions:{fractionalSharePolicy}});
const files=['long-data.mjs','long-data-validation.mjs','long-validation-cache.mjs','long-engine.mjs','long-worker.mjs','account-engine.mjs','corporate-actions.mjs','market-rules.mjs','metrics.mjs','contracts.mjs','../assets/fractional-shares.js','spec.mjs','adapters/core-volume-price.mjs','factor-availability.mjs'];
const codePaths=Object.fromEntries(files.map(name=>[name,join(projectRoot,'platform/quant-factor-platform/backtest',name)]));
const codeHashes=Object.fromEntries(Object.entries(codePaths).map(([name,path])=>[name,hash(path)]));
let dataset,database,job;
try{
  dataset=openLongDataset(projectRoot);
  const master=read(join(pipeline,'security-master.json'));
  if(master.targetCodes.length!==5596||JSON.stringify(Object.keys(dataset.store.stocks).sort())!==JSON.stringify([...master.targetCodes].sort()))throw Error('年度输入必须覆盖已验收的5596只历史全A证券');
  job={runId,status:'running',createdAt:new Date().toISOString(),config:prepared.config,configHash:prepared.configHash,
    snapshotId:dataset.manifest.snapshotId,codeHashes,executionEntry:'project_native_annual_engine',progress:{phase:'auditing',processed:0,total:727}};
  atomic(jobPath,job);
  const report=await runLongBacktest(dataset.store,prepared.config,{runId,snapshotId:job.snapshotId},progress=>{
    job={...job,progress};atomic(jobPath,job);console.log(JSON.stringify({runId,...progress}));
  });
  if(report.status!=='succeeded'||report.observations!==727||report.actualRange.start!=='2023-01-03'||report.actualRange.end!=='2025-12-31'||report.yearly.length!==3)throw Error('完整三年实际运行区间或交易日验收不通过');
  if(Object.values(report.checks).some(value=>value===false))throw Error('实际账户核验有失败项');
  if(Object.entries(codePaths).some(([name,path])=>hash(path)!==codeHashes[name]))throw Error('运行期间执行代码变化，拒绝发布混合版本报告');
  report.provenance.codeHashes=codeHashes;
  report.createdAt=job.createdAt;report.finishedAt=new Date().toISOString();
  job={...job,status:'succeeded',checks:report.checks,finishedAt:report.finishedAt};
  const table=(name,keys,rows)=>writeFileSync(join(directory,name),csvText([keys,...rows.map(row=>keys.map(key=>row[key]))]));
  table('yearly.csv',['period','observations','strategyReturn','benchmarkReturn','excessReturn'],report.yearly);
  table('daily.csv',['date','nav','benchmarkNav','cash','marketValue','dividendsReceivable','equity'],report.daily);
  table('fills.csv',['date','signalDate','code','side','quantity','price','commission','stampDuty','transferFee','cashAfter'],report.fills);
  atomic(join(directory,'corporate-actions.json'),{summary:report.corporateActions,entries:report.corporateActionLedger});
  atomic(join(directory,'result.json'),report);
  writeFileSync(join(directory,'return.svg'),createChartSvg(report,'return'));
  writeFileSync(join(directory,'REPORT.md'),`# 历史全A连续三年回测\n\n运行ID：${runId}\n\n5596只历史证券，${report.actualRange.start}至${report.actualRange.end}，${report.observations}个交易日。\n\n初始资金：${report.config.account.initialCash}元；期末资产：${report.finalAccount.equity}元。\n\n${report.yearly.map(row=>`${row.period}年：策略收益${(row.strategyReturn*100).toFixed(4)}%，基准收益${(row.benchmarkReturn*100).toFixed(4)}%。`).join('\n\n')}\n\n年度边界连续记账。现金红利及送转按登记资格、派发日和可交易日处理；差异化分红适用普通公开市场中小股东。\n\n${report.corporateActions.taxNotice}\n\n${report.provenance.executionModel}\n\n快照SHA-256：${job.snapshotId}\n`);
  database=createResultsDatabase({projectRoot});
  const fraction=report.corporateActions.fractionalAllocation;
  writeFileSync(join(directory,'REPORT.md'),`\n零碎股口径：${fraction.notice}\n\n近似分配${fraction.count}笔，累计舍去${fraction.discardedFractionalQuantity}股，按各次发生日收盘价合计估值差${fraction.estimatedValueDifference}元。${fraction.valuationBasis}。\n`,{flag:'a'});
  atomic(join(directory,'fractional-allocations.json'),{summary:fraction,entries:report.corporateActionLedger.filter(row=>row.phase==='fractional_allocation')});
  const saved=database.archive('annual',job,report);
  const archived=database.detail(saved.id);
  if(archived.snapshotId!==job.snapshotId||archived.observations!==727)throw Error('平台结果库读回核验失败');
  job.database={status:'saved',...saved};atomic(jobPath,job);atomic(join(root,'latest-run.json'),{runId});
  atomic(join(pipeline,'completion/full-acceptance.json'),{schema:'annual-full-acceptance.v1',status:'passed',
    verifiedAt:new Date().toISOString(),runId,snapshotId:job.snapshotId,targetStocks:5596,observations:report.observations,
    actualRange:report.actualRange,yearly:report.yearly,checks:report.checks,codeHashes,resultSha256:hash(join(directory,'result.json')),
    assumptions:{fractionalSharePolicy,fractionalAllocation:fraction,resultClassification:fractionalSharePolicy==='block'?'historical_backtest_strict_fractional_protection':'historical_backtest_with_disclosed_fractional_allocation_model'},
    database:saved,canRunBacktest:true});
  console.log(JSON.stringify({status:'succeeded',runId,snapshotId:job.snapshotId,observations:report.observations,database:saved}));
}catch(error){
  if(job)atomic(jobPath,{...job,status:'failed',finishedAt:new Date().toISOString(),error:error.message,errorCode:error.code||'ANNUAL_COMPLETION_FAILED'});
  atomic(join(pipeline,'completion/full-acceptance.json'),{status:'blocked',runId,error:error.message,errorCode:error.code||'ANNUAL_COMPLETION_FAILED',canRunBacktest:false});
  console.error(error.stack||error.message);process.exitCode=1;
}finally{dataset?.close();database?.close();}
