import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mappingSnapshot,archiveLabel,createPublishedSnapshot,publishedSymbol,researchAvailability,samePublication} from '../assets/collection-sharing.js';

const scope='factor-activity',source='published',target='2026-12-14';
const config={revision:0,configHash:'f'.repeat(64)};
const status=()=>({scope,source,providers:[{id:source,available:true}],
  publication:{scope,source,lastDate:target,coverage:{completed:2,requested:2},assets:2,missingCodes:[],extraCodes:[]}});
const paper={runId:'new',target,stocks:2,totalStocks:3};
const backtest={runId:'new',target,latestVerified:2,published:3};

test('matching receipts do not imply an old archive uses current prices',()=>{
  assert.ok(samePublication(paper,backtest));
  for(const patch of [{runId:'old'},{target:'2026-12-11'},{published:2},{latestVerified:3}])
    assert.equal(samePublication(paper,{...backtest,...patch}),false);
  assert.equal(samePublication({runId:'x',target},{runId:'x',target}),false);
  const snapshot={snapshotId:'arch1',publicationRunId:'old',period:{start:'2026-11-02',end:'2026-11-27'}};
  assert.match(archiveLabel(snapshot,backtest),/历史批次 old/);
  assert.match(archiveLabel(snapshot,{runId:'old'}),/当前批次 old/);
  assert.match(archiveLabel(snapshot,null),/待核对/);
});

test('missing codes, stale configuration and running jobs never trigger a write',async()=>{
  const partial=status(),extra=status(),busy=status(),invalid=status();
  partial.publication.missingCodes=['600000'];
  extra.publication.extraCodes=['000001'];
  busy.job={scope,source,state:'running'};
  invalid.publication.coverage.completed=1;
  const writes=[];
  for(const [saved,state] of [[config,partial],[config,extra],[config,busy],[config,invalid],
      [{...config,revision:-1},status()],[{...config,configHash:''},status()],[config,{...status(),source:'other'}]]){
    await assert.rejects(createPublishedSnapshot(scope,async(url,body)=>{
      if(body)writes.push(body);
      return url.endsWith('/config')?saved:state;
    }));
  }
  assert.deepEqual(writes,[]);
});

test('research rejects an unrelated job, source, adjusted series or snapshot',()=>{
  for(const patch of [{scope:'return-mapping'},{source:'other'},{job:{scope,source:'other'}},
    {ready:{scope,source,adjustment:'none',snapshotId:'raw'}},{ready:{scope:'return-mapping',source,adjustment:'qfq',snapshotId:'other'}}])
    assert.throws(()=>researchAvailability(scope,{...status(),...patch}));
});

test('snapshot creation passes the saved version and requires a job receipt',async()=>{
  const writes=[];
  async function api(url,body){
    if(url.endsWith('/config'))return config;
    if(!body)return status();
    writes.push([url,body]);
    return {...status(),job:{scope,source,state:'running',jobId:'job1'}};
  }
  const response=await createPublishedSnapshot(scope,api);
  assert.equal(response.job.jobId,'job1');
  assert.deepEqual(writes,[['/research-data-api/refresh',{scope,source,...config}]]);
  await assert.rejects(createPublishedSnapshot(scope,(url,body)=>body?status():api(url)),/任务回执/);
});

test('single-stock reader distinguishes earlier receipts and rejects non-published prices',()=>{
  const code='600000',entry={code,day:[{d:'2026-12-11',c:10}],provenance:{adjust:'none',dailyCollection:{runId:'new',checkedThrough:target}}};
  const feed={meta:{publication:paper,mode:'a-share-unified'},symbols:[entry]};
  assert.ok(publishedSymbol(feed,code).current);
  entry.provenance.dailyCollection={runId:'old',checkedThrough:'2026-12-11'};
  assert.equal(publishedSymbol(feed,code).current,false);
  assert.throws(()=>publishedSymbol(feed,'000001'));
  entry.day.push({d:target,c:11});
  assert.throws(()=>publishedSymbol(feed,code),/核验范围/);
  entry.day.pop();
  entry.provenance.adjust='qfq';
  assert.throws(()=>publishedSymbol(feed,code));
  entry.provenance.adjust='none';
  delete entry.provenance.dailyCollection;
  assert.throws(()=>publishedSymbol(feed,code));
});

test('mapping accepts only a complete independent forward-adjusted snapshot',()=>{
  const id={scope:'return-mapping',source:'sina'};
  const ready={...id,snapshotId:'md_1',assets:60,rows:42000,lastDate:target,adjustment:'qfq',
    coverage:{requested:60,completed:60,failed:0}};
  assert.equal(mappingSnapshot({...id,ready}),ready);
  assert.equal(mappingSnapshot({...id,ready:null}),null);
  for(const patch of [{scope:'factor-activity'},{source:'published'},{adjustment:'none'},
      {coverage:{requested:60,completed:59,failed:1}},{lastDate:'2026-02-30'}])
    assert.throws(()=>mappingSnapshot({...id,ready:{...ready,...patch}}));
});
