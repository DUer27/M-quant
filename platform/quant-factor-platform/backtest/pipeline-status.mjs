import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
const read=(file,fallback=null)=>existsSync(file)?JSON.parse(readFileSync(file,'utf8')):fallback;
export function readAnnualPipeline(root){
  const base=join(root,'pipeline'),policy=read(join(base,'policy.json'));
  if(!policy)return null;
  const coverage=read(join(base,'status-coverage.json')),collection=read(join(base,'collection-status.json'));
  const names=read(join(base,'szse-name-intervals.json'));
  const symbols=read(join(base,'symbol-history-verification.json'));
  return {schema:'annual-pipeline-status.v1',requestedRange:policy.requestedRange,
    targetStocks:policy.masterSummary?.targetStocks??coverage?.targetStocks??null,
    stages:policy.stages,collection,masterSummary:policy.masterSummary,
    symbolHistory:symbols?{status:symbols.status,verifiedAt:symbols.verifiedAt,targetStocks:symbols.targetStocks,structure:symbols.structure,pilotDate:symbols.pilotDate,batchDate:symbols.batchDate,priceRows:symbols.prices?.counts?.uniqueObservedSecurityDays}:null,
    coverage:coverage?{updatedAt:coverage.updatedAt,state:coverage.state,counts:coverage.counts,byExchange:coverage.byExchange,blockers:coverage.blockers,canRunBacktest:coverage.canRunBacktest}:null,
    alternateSources:{szse:names?{records:names.sourceRecords,stocksWithIntervals:names.stocksWithIntervals,crossCheck:names.crossCheck}:null},
    progress:read(join(base,'status-assembly-progress.json')),
    numericFallback:policy.numericFallback,canRunBacktest:coverage?.canRunBacktest===true&&policy.stages.every(stage=>stage.status==='completed')};
}