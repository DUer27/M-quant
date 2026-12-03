import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
const read=(file,fallback=null)=>existsSync(file)?JSON.parse(readFileSync(file,'utf8')):fallback;
export function readAnnualPipeline(root){
  const base=join(root,'pipeline'),policy=read(join(base,'policy.json'));
  if(!policy)return null;
  const coverage=read(join(base,'status-coverage.json')),collection=read(join(base,'collection-status.json'));
  const names=read(join(base,'szse-name-intervals.json'));
  const symbols=read(join(base,'symbol-history-verification.json'));
  const st=read(join(base,'st-acceptance.json'));
  const components=read(join(base,'components-status.json'));
  const coverageBlockers=(coverage?.blockers||[]).filter(message=>
    !(st?.status==='passed'&&coverage?.counts?.missingStRows===0&&/^历史ST状态仍有\d+个证券日待核验$/.test(message))&&
    !(components?.components?.benchmark?.status==='passed'&&message==='完整三年的沪深300基准尚未通过年度准入核验'));

  return {schema:'annual-pipeline-status.v1',requestedRange:policy.requestedRange,
    targetStocks:policy.masterSummary?.targetStocks??coverage?.targetStocks??null,
    stages:policy.stages,collection,masterSummary:policy.masterSummary,
    symbolHistory:symbols?{status:symbols.status,verifiedAt:symbols.verifiedAt,targetStocks:symbols.targetStocks,structure:symbols.structure,pilotDate:symbols.pilotDate,batchDate:symbols.batchDate,priceRows:symbols.prices?.counts?.uniqueObservedSecurityDays}:null,
    stVerification:st?{status:st.status,verifiedAt:st.verifiedAt,targetStocks:st.targetStocks,requestedRange:st.requestedRange,includesBaseDate:st.includesBaseDate,expectedRows:st.expectedRows,knownStRows:st.knownStRows,missingStRows:st.missingStRows,byExchange:st.byExchange,sources:st.sources,rebuildVerified:st.rebuildVerified}:null,
    coverage:coverage?{updatedAt:coverage.updatedAt,state:coverage.state,counts:coverage.counts,byExchange:coverage.byExchange,blockers:coverageBlockers,canRunBacktest:coverage.canRunBacktest}:null,
    alternateSources:{szse:names?{records:names.sourceRecords,stocksWithIntervals:names.stocksWithIntervals,crossCheck:names.crossCheck}:null},
    components:components?{status:components.status,updatedAt:components.updatedAt,implementations:components.implementations,
      targetStocks:components.targetStocks,missingBundleInputs:components.missingBundleInputs,blockers:components.blockers,
      results:Object.fromEntries(Object.entries(components.components||{}).map(([name,result])=>[name,
        {status:result.status,error:result.error,rows:result.rows,expectedRows:result.expectedRows,maximumDifference:result.maximumDifference,comparedValues:result.comparedValues,
         mismatchCount:result.mismatchCount,snapshotId:result.snapshotId,scope:result.scope}]))}:null,
    progress:read(join(base,'status-assembly-progress.json')),
    numericFallback:policy.numericFallback,canRunBacktest:coverage?.canRunBacktest===true&&policy.stages.every(stage=>stage.status==='completed')};
}
