import {sharedRequests} from './collection-demand.mjs';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {normalizeSecurity,quoteCodeSupported,simulationCodeSupported} from './security-master.mjs';
import {MAX_TARGETS,SLICE_SIZE,HTTP_BATCH,validateTargets,sweepPlan,observeSlice,aggregateSlices} from './market-sweep.mjs';
import {snapshotPhase} from './paper-snapshot.mjs';
import {collectionFocus,assertIntradayAutomationOpen} from './collection-focus.mjs';

const quoteProviders=['sina','tencent','eastmoney'];
const chinaClock=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
function observationSession(time,dates){
  const parts=Object.fromEntries(chinaClock.formatToParts(new Date(time)).map(p=>[p.type,p.value])),day=parts.year+'-'+parts.month+'-'+parts.day,clock=parts.hour+':'+parts.minute+':'+parts.second;
  const calendarKnown=!!dates.length&&dates[0]<=day&&dates.at(-1)>=day,phase=snapshotPhase(time,dates);let snapshotKind=null,tradeDate=null;
  if(calendarKnown){if(dates.includes(day)&&clock>='11:30:00'&&clock<'13:00:00'){snapshotKind='break';tradeDate=day;}
    else if(dates.includes(day)&&clock>='15:00:00'){snapshotKind='close';tradeDate=day;}
    else if(!dates.includes(day)||clock<'09:30:00'){tradeDate=dates.filter(d=>d<day).at(-1)||null;if(tradeDate)snapshotKind='close';}}
  const liveSince=calendarKnown&&['continuous','auction'].includes(phase)
    ?Date.parse(day+'T'+(clock<'11:30:00'?'09:30:00':'13:00:00')+'+08:00'):null;
  return {phase,calendarKnown,snapshotKind,tradeDate,liveSince};
}
function matchesSessionSnapshot(source,session){
  if(!session.snapshotKind||!Number.isFinite(source))return false;
  // Providers may update their closing snapshots after 15:00 (e.g. 16:15).
  const start=Date.parse(session.tradeDate+'T'+(session.snapshotKind==='break'?'11:29:00':'14:57:00')+'+08:00'),end=Date.parse(session.tradeDate+'T'+(session.snapshotKind==='break'?'13:00:00':'23:59:59')+'+08:00');
  return source>=start&&source<end;
}
function isFreshMarketObservation(source,current,session){
  // A pre-open or lunch timestamp can still be under 15 seconds old when trading resumes.
  return session.liveSince!==null&&source>=session.liveSince&&source<=current&&current-source<=15000;
}

export function createMarketCenter({projectRoot,library=()=>({stocks:[]}),fetchQuotes,now=()=>new Date(),timers=true}={}) {
  const directory=join(projectRoot,'outputs/live-market-data/market-center');mkdirSync(directory,{recursive:true});
  const db=new DatabaseSync(join(directory,'market-center.sqlite'));db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS securities(id TEXT PRIMARY KEY,code TEXT NOT NULL,exchange TEXT NOT NULL,name TEXT NOT NULL,board TEXT NOT NULL,status TEXT NOT NULL,metadata TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS security_code ON securities(code); CREATE INDEX IF NOT EXISTS security_exchange ON securities(exchange,board);
    CREATE TABLE IF NOT EXISTS quotes(security_id TEXT NOT NULL,provider TEXT NOT NULL,source_ms INTEGER NOT NULL,received_ms INTEGER NOT NULL,signature TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(security_id,provider));
    CREATE INDEX IF NOT EXISTS quote_source ON quotes(provider,source_ms);
    CREATE TABLE IF NOT EXISTS quote_events(id INTEGER PRIMARY KEY,security_id TEXT NOT NULL,provider TEXT NOT NULL,source_ms INTEGER NOT NULL,received_ms INTEGER NOT NULL,payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS batches(id INTEGER PRIMARY KEY,at TEXT NOT NULL,summary TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS registry_imports(id INTEGER PRIMARY KEY,at TEXT NOT NULL,source TEXT NOT NULL,records INTEGER NOT NULL,note TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS registry_snapshots(id TEXT PRIMARY KEY,at TEXT NOT NULL,source TEXT NOT NULL,candidate_hash TEXT NOT NULL,state TEXT NOT NULL,current_count INTEGER NOT NULL,delisted_count INTEGER NOT NULL,coverage TEXT NOT NULL,payload TEXT NOT NULL);`);
  const stamp=()=>now().toISOString(),encode=JSON.stringify,readSetting=(key,fallback)=>{const row=db.prepare('SELECT value FROM settings WHERE key=?').get(key);return row?JSON.parse(row.value):fallback;};
  const setSetting=(key,value)=>db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,encode(value));
  let revision=readSetting('revision',0),dataRevision=readSetting('dataRevision',0),state={running:false,active:false,codes:readSetting('targets',['000001','600036','601398']),intervalMs:3000,effectiveIntervalMs:3000,failures:0,rounds:0,lastError:null,lastAt:null,lastRound:null,nextAt:null,notice:'统一行情中心已就绪，重启后采集暂停'};
  let timer=null,epoch=0,disposed=false,activeController=null;const consumers=new Map();
  function deliver(id,consumer,batch,meta){if(consumer.busy){consumer.pending={batch,meta};consumer.coalesced=(consumer.coalesced||0)+1;return;}consumer.busy=true;let task;try{task=consumer.fn(batch,meta);}catch(error){consumer.lastError=error.message;consumer.busy=false;return;}Promise.resolve(task).then(result=>{consumer.lastAt=stamp();consumer.lastError=result?.error||result?.feed?.lastError||null;consumer.delivered++;},error=>{consumer.lastError=error.message;}).finally(()=>{consumer.busy=false;const pending=consumer.pending;consumer.pending=null;if(pending&&!disposed&&consumers.get(id)===consumer)deliver(id,consumer,pending.batch,pending.meta);});}
  function transaction(fn){db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}}
  function bump(){revision++;setSetting('revision',revision);}
  // Derive quote compatibility on read, preserving the original, hash-checked registry snapshots.
  const metadata=row=>{
    const s=JSON.parse(row.metadata);
    s.quoteAdapterSupported=quoteCodeSupported(s.code);
    if(!simulationCodeSupported(s.code))s.simulationSupport='adapter-or-rule-pending';
    return s;
  };
  const findSecurity=db.prepare('SELECT metadata FROM securities WHERE id=? OR code=? ORDER BY id LIMIT 1');
  const security=id=>{const row=findSecurity.get(id,id);return row?metadata(row):null;};
  function universe({exchange=''}={}){
    if(!['','SH','SZ','BJ'].includes(exchange))throw Error('交易所无效');
    const rows=db.prepare("SELECT code,exchange,status FROM securities WHERE (?='' OR exchange=?) ORDER BY exchange,code").all(exchange,exchange);
    const codes=[],byExchange={SH:0,SZ:0,BJ:0};
    for(const row of rows){
      if(row.status!=='listed'||!quoteCodeSupported(row.code))continue;
      codes.push(row.code);
      byExchange[row.exchange]++;
    }
    return {codes,byExchange,excluded:rows.length-codes.length,revision};
  }
  function upsertMaster(records,{source='manual-unverified',seed=false}={}) {
    if(!Array.isArray(records)||!records.length||records.length>20000)throw Error('主表每批需要1—20000条记录');const normalized=records.map(r=>normalizeSecurity(r,{source,asOf:stamp()}));if(new Set(normalized.map(r=>r.id)).size!==normalized.length)throw Error('同一导入批次证券重复');
    if(seed&&normalized.every(row=>security(row.id)))return {inserted:0,updated:0,total:db.prepare('SELECT COUNT(*) n FROM securities').get().n,revision};
    let inserted=0,updated=0;transaction(()=>{const put=db.prepare('INSERT INTO securities VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,status=excluded.status,metadata=excluded.metadata');
      for(let row of normalized){const previous=security(row.id);if(previous&&seed)continue;if(previous){row={...row,listingDate:row.listingDate||previous.listingDate,delistingDate:row.delistingDate||previous.delistingDate,listingStatus:row.listingStatus==='unknown'?previous.listingStatus:row.listingStatus};updated++;}else inserted++;row.simulationSupport=simulationCodeSupported(row.code)&&!row.nameRisk&&row.listingStatus!=='delisted'?'snapshot-model-only':'adapter-or-rule-pending';put.run(row.id,row.code,row.exchange,row.name,row.board,row.listingStatus,encode(row));}
      db.prepare('INSERT INTO registry_imports(at,source,records,note) VALUES(?,?,?,?)').run(stamp(),source,normalized.length,'只合并，不将未返回的股票推断为退市；未知日期保留空值');bump();});return {inserted,updated,total:db.prepare('SELECT COUNT(*) n FROM securities').get().n,revision};
  }
  function syncLibrary(){const stocks=library()?.stocks||[];if(!stocks.length)return {inserted:0,updated:0};return upsertMaster(stocks,{source:'existing-stock-library',seed:true});}
  syncLibrary();
  function validateRegistryCandidate(candidate){
    if(!candidate||candidate.schema!=='market.security-registry-candidate.v1'||!Number.isFinite(Date.parse(candidate.fetchedAt))||!Array.isArray(candidate.current)||!Array.isArray(candidate.delisted))throw Error('交易所名录候选文件格式或抓取时间无效');
    const current=candidate.current,dead=candidate.delisted,coverage={SH:0,SZ:0,BJ:0},sources={SH:new Set(['SSE-main-current','SSE-STAR-current']),SZ:new Set(['SZSE-A-current']),BJ:new Set(['BSE-listed-current'])};
    if(current.length<4500||current.length>10000||current.length+dead.length>15000)throw Error('当前上市名录总数不在全市场保守边界内');
    const ids=new Set();for(const r of current){const s=normalizeSecurity(r,{source:r.sourceStatus,asOf:candidate.fetchedAt});if(!sources[s.exchange].has(r.sourceStatus)||r.listingStatus!=='listed'||!r.listingDate)throw Error('上市名录的来源、状态或上市日期缺失：'+s.id);if(ids.has(s.id))throw Error('当前上市名录证券重复：'+s.id);ids.add(s.id);coverage[s.exchange]++;}
    if(coverage.SH<1800||coverage.SZ<2000||coverage.BJ<150||Object.keys(coverage).some(k=>coverage[k]!==candidate.coverage?.[k]))throw Error('沪深北上市名录覆盖数与候选统计不符：'+JSON.stringify(coverage));
    const deadIds=new Set();for(const r of dead){const s=normalizeSecurity(r,{source:r.sourceStatus,asOf:candidate.fetchedAt}),expected=s.exchange==='SH'?'SSE-delisted-register':'SZSE-delisted-register',evidenceDate=r.delistingDate||r.delistingEventDate;if(s.exchange==='BJ'||r.sourceStatus!==expected||r.listingStatus!=='delisted'||!evidenceDate||r.listingDate&&evidenceDate<r.listingDate||s.exchange==='SH'&&r.delistingDate)throw Error('退市名录的来源、状态或日期语义无效：'+s.id);if(ids.has(s.id)||deadIds.has(s.id))throw Error('上市与退市名录相互冲突或重复：'+s.id);deadIds.add(s.id);}
    const material={schema:candidate.schema,fetchedAt:candidate.fetchedAt,current,delisted:dead,coverage};return {current,delisted:dead,coverage,hash:digest(material),validatedAt:stamp(),candidate:{...candidate,coverage}};
  }
  function registryStatus(){const row=db.prepare("SELECT id,at,source,candidate_hash,state,current_count,delisted_count,coverage FROM registry_snapshots ORDER BY at DESC LIMIT 1").get();let lastImport=null;if(row)lastImport={...row,coverage:JSON.parse(row.coverage)};return {scope:'当前上市集合完整性已做交易所快照核验；退市历史仅覆盖候选文件声明的沪深来源',lastImport,bseDelistedHistory:'not-provided-by-current-adapter',statusCounts:db.prepare('SELECT status,COUNT(*) count FROM securities GROUP BY status').all(),currentCounts:db.prepare("SELECT exchange,board,COUNT(*) count FROM securities WHERE status='listed' GROUP BY exchange,board").all()};}
  function importRegistry(candidate,{expectedRevision}={}){if(expectedRevision!==revision)throw Error('主表版本已变化，请刷新后导入');const checked=validateRegistryCandidate(candidate),current=[...checked.current.map(r=>({...r,registrySourceStatus:r.sourceStatus,registrySnapshotHash:checked.hash})),...checked.delisted.map(r=>({...r,registrySourceStatus:r.sourceStatus,registrySnapshotHash:checked.hash}))];
    const priorPayload=[],afterHashes=[],snapshotId=randomUUID(),asOf=new Date(candidate.fetchedAt).toISOString();let inserted=0,updated=0;
    transaction(()=>{const put=db.prepare('INSERT INTO securities VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,status=excluded.status,metadata=excluded.metadata');
      for(const r of current){let row=normalizeSecurity({...r,delistingDate:r.delistingDate||null},{source:r.sourceStatus,asOf});row={...row,delistingEventDate:r.delistingEventDate||null,delistingEventLabel:r.delistingEventLabel||null,registrySourceStatus:r.sourceStatus,registrySnapshotId:snapshotId,registryAsOf:asOf};if(row.listingStatus==='listed')row.delistingDate=null;row.simulationSupport=simulationCodeSupported(row.code)&&!row.nameRisk&&row.listingStatus==='listed'?'snapshot-model-only':'adapter-or-rule-pending';const old=db.prepare('SELECT metadata FROM securities WHERE id=?').get(row.id),prior=old?JSON.parse(old.metadata):null;priorPayload.push({id:row.id,metadata:prior});if(prior)updated++;else inserted++;put.run(row.id,row.code,row.exchange,row.name,row.board,row.listingStatus,encode(row));afterHashes.push({id:row.id,hash:digest(row)});}
      const payload={id:snapshotId,candidateHash:checked.hash,fetchedAt:candidate.fetchedAt,currentCount:checked.current.length,delistedCount:checked.delisted.length,priorPayload,afterHashes};db.prepare('INSERT INTO registry_snapshots VALUES(?,?,?,?,?,?,?,?,?)').run(snapshotId,stamp(),candidate.source,checked.hash,'imported',checked.current.length,checked.delisted.length,encode(checked.coverage),encode(payload));db.prepare('INSERT INTO registry_imports(at,source,records,note) VALUES(?,?,?,?)').run(stamp(),candidate.source,current.length,'完整候选已校验；缺席证券未被推断退市，主表记录含可回退快照ID');bump();});return {id:snapshotId,candidateHash:checked.hash,inserted,updated,currentCount:checked.current.length,delistedCount:checked.delisted.length,coverage:checked.coverage,revision,registry:registryStatus()};
  }
  function rollbackRegistry(id,{expectedRevision}={}){if(expectedRevision!==revision)throw Error('主表版本已变化，请刷新后回退');const record=db.prepare('SELECT * FROM registry_snapshots WHERE id=?').get(id);if(!record||record.state!=='imported')throw Error('指定快照不存在或已回退');const payload=JSON.parse(record.payload),current=payload.afterHashes.map(x=>({id:x.id,hash:x.hash}));transaction(()=>{for(const item of current){const row=db.prepare('SELECT metadata FROM securities WHERE id=?').get(item.id);if(!row||digest(JSON.parse(row.metadata))!==item.hash)throw Error('证券 '+item.id+' 导入后又发生修改；为避免覆盖新资料，本次回退未执行');}
      for(const prior of payload.priorPayload){const currentRow=JSON.parse(db.prepare('SELECT metadata FROM securities WHERE id=?').get(prior.id).metadata);if(prior.metadata){const p=prior.metadata;db.prepare('UPDATE securities SET code=?,exchange=?,name=?,board=?,status=?,metadata=? WHERE id=?').run(p.code,p.exchange,p.name,p.board,p.listingStatus,encode(p),p.id);}else{const reverted={...currentRow,listingDate:null,delistingDate:null,listingStatus:'unknown',metadataSource:'registry-import-rolled-back',metadataAsOf:stamp(),registryImportRolledBack:id,registrySourceStatus:null,registrySnapshotId:null,registryAsOf:null,simulationSupport:'adapter-or-rule-pending'};db.prepare('UPDATE securities SET status=?,metadata=? WHERE id=?').run('unknown',encode(reverted),prior.id);}}
      db.prepare("UPDATE registry_snapshots SET state='rolled-back' WHERE id=?").run(id);db.prepare('INSERT INTO registry_imports(at,source,records,note) VALUES(?,?,?,?)').run(stamp(),record.source,payload.currentCount+payload.delistedCount,'按快照回退至导入前元数据；新收录记录软回退为待核对，报价历史保留');bump();});return {rolledBack:id,revision,registry:registryStatus()};}
  function master({query='',exchange='',board='',offset=0,limit=50}={}) {
    offset=Number(offset);limit=Number(limit);if(!Number.isInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>200)throw Error('分页参数无效');
    query=String(query).slice(0,80);if(exchange&&!['SH','SZ','BJ'].includes(exchange)||board&&!['main','star','chinext','beijing'].includes(board))throw Error('交易所或板块无效');
    const where=[],args=[];if(query){where.push('(code LIKE ? OR name LIKE ?)');args.push('%'+query+'%','%'+query+'%');}if(exchange){where.push('exchange=?');args.push(exchange);}if(board){where.push('board=?');args.push(board);}const filter=where.length?' WHERE '+where.join(' AND '):'';
    return {revision,total:db.prepare('SELECT COUNT(*) n FROM securities'+filter).get(...args).n,offset,limit,records:db.prepare('SELECT metadata FROM securities'+filter+' ORDER BY exchange,code LIMIT ? OFFSET ?').all(...args,limit,offset).map(metadata),scope:'已导入主表；不是已确认完整的全A股名单'};
  }
  const digest=data=>createHash('sha256').update(encode(data)).digest('hex');
  const existing=db.prepare('SELECT source_ms,signature FROM quotes WHERE security_id=? AND provider=?');
  const known=db.prepare('SELECT 1 FROM securities WHERE id=?');
  const addObserved=db.prepare('INSERT INTO securities VALUES(?,?,?,?,?,?,?)');
  // The SQLite latest view is for browsing. A paper order may only use rows
  // seen together in the most recent successful delivery for the requested codes.
  const lastReceipts=new Map();
  function ingest(batch){if(!batch||batch.schema!=='paper.quote-batch.v1'||!Array.isArray(batch.providers)||!Array.isArray(batch.codes)||batch.codes.length>20000)throw Error('行情批次格式无效');const requested=new Set(batch.codes),current=now().getTime(),session=observationSession(current,calendar()),summary={at:stamp(),accepted:0,duplicates:0,rejected:[],providers:[],providerResults:[],durationMs:0},start=performance.now();
    transaction(()=>{const put=db.prepare('INSERT INTO quotes VALUES(?,?,?,?,?,?) ON CONFLICT(security_id,provider) DO UPDATE SET source_ms=excluded.source_ms,received_ms=excluded.received_ms,signature=excluded.signature,payload=excluded.payload'),event=db.prepare('INSERT INTO quote_events(security_id,provider,source_ms,received_ms,payload) VALUES(?,?,?,?,?)');
      for(const provider of batch.providers){if(!quoteProviders.includes(provider.provider))throw Error('行情来源未注册');const name=provider.provider,received=Date.parse(provider.receivedAt||batch.receivedAt),result={provider:name,requested:batch.codes.filter(quoteCodeSupported).length,rows:provider.data?.length||0,accepted:0,duplicates:0,rejected:0,error:provider.error||null,requestMs:provider.requestMs??null,attempts:provider.attempts||[]};summary.providers.push({provider:name,rows:provider.data?.length||0,error:provider.error||null,requestMs:provider.requestMs??null,attempts:provider.attempts||[]});
        for(const raw of provider.data||[])try{if(!requested.has(raw.code)||raw.source!==name+'.quote')throw Error('证券或来源不在本轮名单');const item=normalizeSecurity({code:raw.code,name:raw.name},{source:'quote-observed',asOf:stamp()}),source=Date.parse(raw.source_time),age=current-source;
          if(!Number.isFinite(received)||current-received>15000||received>current+2000)throw Error('接收时间异常/过期');
          if(!Number.isFinite(source)||age< -2000||source>received+2000)throw Error('源时间缺失或异常');
          if(age>15000&&!matchesSessionSnapshot(source,session))throw Error(session.snapshotKind?'源时间不属于最近交易时段的休市快照':'源时间已过期（盘中上限15秒；休市快照需有效交易日历）');
          if(!Number.isFinite(raw.last)||raw.last<=0||!Number.isSafeInteger(raw.volume_shares)||raw.volume_shares<0||!Array.isArray(raw.bids)||!Array.isArray(raw.asks))throw Error('价格、累计量或盘口格式无效');
          if(!known.get(item.id)){addObserved.run(item.id,item.code,item.exchange,item.name,item.board,item.listingStatus,encode(item));}
          const stable={...raw};delete stable.age_seconds;delete stable.fresh;const signature=digest(stable),old=existing.get(item.id,name);
          if(old&&source<old.source_ms)throw Error('乱序行情');if(old&&source===old.source_ms){if(old.signature===signature){summary.duplicates++;result.duplicates++;continue;}throw Error('同源同时间内容冲突，保留上一有效值');}
          const payload=encode({...raw,securityId:item.id,receivedAt:new Date(received).toISOString(),quality:'observation-only',executionEligible:false});put.run(item.id,name,source,received,signature,payload);event.run(item.id,name,source,received,payload);summary.accepted++;result.accepted++;
        }catch(error){summary.rejected.push({provider:name,code:raw?.code||null,reason:error.message});result.rejected++;}
        summary.providerResults.push(result);
      }
      summary.durationMs=Math.round((performance.now()-start)*100)/100;db.prepare('INSERT INTO batches(at,summary) VALUES(?,?)').run(summary.at,encode(summary));db.exec('DELETE FROM batches WHERE id <= (SELECT COALESCE(MAX(id),0)-120 FROM batches)');
      db.exec('DELETE FROM quote_events WHERE id <= (SELECT COALESCE(MAX(id),0)-200000 FROM quote_events)');dataRevision++;setSetting('dataRevision',dataRevision);
    });
    const receipt=Symbol(), rejected=new Set(summary.rejected.map(r=>r.provider+':'+r.code));
    for(const code of requested)lastReceipts.set(code,{receipt,times:new Map()});
    for(const p of batch.providers)for(const q of p.data||[]){
      if(requested.has(q?.code)&&!rejected.has(p.provider+':'+q.code))
        lastReceipts.get(q.code).times.set(p.provider,q.source_time);
    }
    return summary;
  }
  function latest({provider='sina',offset=0,limit=50,query=''}={}){if(!quoteProviders.includes(provider))throw Error('来源无效');offset=Number(offset);limit=Number(limit);if(!Number.isInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>200)throw Error('分页参数无效');const current=now().getTime(),session=observationSession(current,calendar()),args=[provider,'%'+String(query).slice(0,80)+'%','%'+String(query).slice(0,80)+'%'];const filter=' FROM quotes q JOIN securities s ON s.id=q.security_id WHERE q.provider=? AND (s.code LIKE ? OR s.name LIKE ?)';return {provider,total:db.prepare('SELECT COUNT(*) n'+filter).get(...args).n,records:db.prepare('SELECT q.payload'+filter+' ORDER BY q.security_id LIMIT ? OFFSET ?').all(...args,limit,offset).map(r=>{const q=JSON.parse(r.payload),source=Date.parse(q.source_time),age=(current-source)/1000,snapshotKind=matchesSessionSnapshot(source,session)?session.snapshotKind:null;return {...q,ageSeconds:Math.round(age*100)/100,fresh:isFreshMarketObservation(source,current,session),snapshotKind};}),offset,limit};}
  function calendar(){try{return JSON.parse(readFileSync(join(projectRoot,'outputs/live-market-data/calendar.json'),'utf8').replace(/^\uFEFF/,'')).dates||[];}catch{return[];}}
  function status(){
    const current=now().getTime(),session=observationSession(current,calendar());
    const total=db.prepare('SELECT COUNT(*) n FROM securities').get().n;
    const targets=new Set(state.codes);
    const providers=quoteProviders.map(provider=>{
      const rows=db.prepare('SELECT security_id,source_ms FROM quotes WHERE provider=?').all(provider);
      const result={provider,saved:rows.length,fresh:0,snapshots:0,stale:0,targetCovered:0,targetFresh:0,targetSnapshots:0};
      for(const row of rows){
        const selected=targets.has(row.security_id.slice(0,6));
        if(selected)result.targetCovered++;
        if(matchesSessionSnapshot(row.source_ms,session)){result.snapshots++;if(selected)result.targetSnapshots++;}
        else if(isFreshMarketObservation(row.source_ms,current,session)){result.fresh++;if(selected)result.targetFresh++;}
        else result.stale++;
      }
      return result;
    });
    // Keep a standby source out of active coverage totals until it has been used.
    if(!providers.at(-1).saved&&!state.lastRound?.providers?.some(p=>p.provider==='eastmoney'))providers.pop();
    return {schema:'market.center.v1',focus:collectionFocus(projectRoot),at:stamp(),revision,dataRevision,session,masterCount:total,masterScope:registryStatus().lastImport?.state==='imported'?'全量当前沪深北名录已按交易所列表核验；退市历史覆盖范围单独标注':'已导入名单；尚未确认全A股完整覆盖',registry:registryStatus(),exchanges:db.prepare('SELECT exchange,COUNT(*) count FROM securities GROUP BY exchange').all(),boards:db.prepare('SELECT board,COUNT(*) count FROM securities GROUP BY board').all(),collection:{...state,codes:[...state.codes],progress:structuredClone(state.progress),targetCount:state.codes.length},providers,consumers:[...consumers.entries()].map(([id,c])=>({id,lastAt:c.lastAt||null,lastError:c.lastError||null,delivered:c.delivered||0,busy:!!c.busy,coalesced:c.coalesced||0,codes:c.codes||[]})),storage:{engine:'SQLite WAL',latestRows:db.prepare('SELECT COUNT(*) n FROM quotes').get().n,retainedEvents:db.prepare('SELECT COUNT(*) n FROM quote_events').get().n,hotEventLimit:200000,coldArchiveImplemented:false},capabilities:{masterExchanges:['SH','SZ','BJ'],currentNetworkMaxSymbols:MAX_TARGETS,httpBatchSize:HTTP_BATCH,sliceSize:SLICE_SIZE,currentQuoteCodePrefixes:['00','30','60','688','689','920'],rollingCoverage:true,perProviderOutcomes:true,wholeMarketFeedConnected:false},brokerExecutionAllowed:false};}
  function targets(codes,{persist=true}={}){
    validateTargets(codes);
    const selected=new Set(codes);
    const required=[...new Set([...consumers.values()].flatMap(c=>c.codes))].filter(c=>!selected.has(c));
    if(required.length)throw Error('仍有消费者依赖 '+required.join(',')+'，请先暂停相关账户接收');
    if(encode(codes)===encode(state.codes))return;
    state.codes=[...codes];
    if(!state.active)state.progress=null;
    if(persist)setSetting('targets',state.codes);
    bump();
  }
  function schedule(delay=state.effectiveIntervalMs){if(!timers||!state.running||disposed)return;state.nextAt=new Date(now().getTime()+delay).toISOString();timer=setTimeout(()=>{timer=null;cycle().catch(()=>{});},delay);timer.unref?.();}
  function closeSession(dates){
    state.running=false;
    state.notice='非已知交易时段，中心自动采集暂停';
    for(const [id,consumer] of consumers)deliver(id,consumer,null,{sessionEnded:true,calendarKnown:dates.at(-1)>=stamp().slice(0,10)});
  }

  async function cycle({selection=state.codes,isolated=false}={}){
    if(state.running&&collectionFocus(projectRoot).intraday_sealed&&state.scope!=='paper-account'){pause();return status();}
    if(state.active)throw Error('行情中心正在采集，请等待');
    if(disposed)throw Error('行情中心已关闭');
    const begin=Date.now(),token=epoch,controller=new AbortController();
    activeController=controller;
    state.active=true;
    const interrupted=()=>token!==epoch||disposed||controller.signal.aborted;
    const dates=calendar();
    const summaries=[];
    const subscribed=new Set([...consumers.values()].flatMap(c=>c.codes));
    const paperScope=isolated||state.running&&state.scope==='paper-account';
    let responseBatch,progress,batchSize=HTTP_BATCH;
    function sessionChanged(){
      if(!state.running)return false;
      const current=snapshotPhase(stamp(),dates);
      if(current==='continuous')return false;
      if(current==='break'){
        state.notice='午间休市，保留缓存，13:00后继续';
        state.lastRound={at:stamp(),phase:current,waiting:true};
      }else closeSession(dates);
      if(progress)progress.phase='paused';
      return true;
    }
    async function readSlice(codes,priorityOnly=false){
      let batch;
      try{
        // Never expand a full-market sweep into per-symbol standby requests.
        const fallbackCodes=snapshotPhase(stamp(),dates)==='continuous'
          ?codes.filter(code=>(paperScope||subscribed.has(code))&&simulationCodeSupported(code)):[];
        batch=await requestQuotes(codes,{signal:controller.signal,batchSize,fallbackCodes});
        for(const p of batch.providers||[])if(p.provider!=='eastmoney'&&Number.isInteger(p.effectiveBatchSize)&&p.effectiveBatchSize>0)
          batchSize=Math.min(batchSize,p.effectiveBatchSize);
      }catch(error){
        if(interrupted())return;
        if(progress.chunks===1)throw error;
        batch={schema:'paper.quote-batch.v1',codes,receivedAt:stamp(),providers:['sina','tencent'].map(provider=>({provider,data:[],error:error.message}))};
      }
      if(interrupted()||sessionChanged())return;
      if(batch?.schema!=='paper.quote-batch.v1'||!Array.isArray(batch.providers))throw Error('报价适配器没有返回有效批次');
      // Only accept codes from this slice. The provider cannot widen the requested universe.
      batch={...batch,codes:[...codes]};
      const summary=ingest(batch);
      if(!priorityOnly){
        observeSlice(progress,codes,batch,summary,begin);
        summaries.push(summary);
      }
      const session=observationSession(+now(),dates);
      if(progress.chunks===1||consumers.size){
        const safe=cachedBatch(codes,{currentOnly:true});
        safe.providers=safe.providers.filter(p=>batch.providers.some(v=>v.provider===p.provider));
        for(const p of safe.providers){
          const source=batch.providers.find(v=>v.provider===p.provider);
          const incoming=new Map((source?.data||[]).map(q=>[q.code,q.source_time]));
          const rejected=new Set(summary.rejected.filter(r=>r.provider===p.provider).map(r=>r.code));
          p.data=p.data.filter(q=>!session.snapshotKind&&!rejected.has(q.code)&&incoming.get(q.code)===q.source_time&&
            +now()-Date.parse(q.source_time)<=15000&&+now()-Date.parse(q.source_time)>=-2000);
          p.error=source?.error||null;
          p.requestMs=source?.requestMs??null;
          p.retryAt=source?.retryAt||null;
          p.httpStatus=source?.httpStatus||null;
        }
        if(progress.chunks===1)responseBatch=safe;
        if(!session.snapshotKind){
          const selected=new Set(codes);
          for(const [id,consumer] of consumers){
            if(!consumer.codes.every(code=>selected.has(code))||priorityOnly&&!consumer.codes.length)continue;
            deliver(id,consumer,safe,{summary});
          }
        }
      }
      const denied=batch.providers.find(p=>[403,429].includes(p.httpStatus));
      // A routed paper batch already quarantined the denied provider. Preserve
      // the independent stop-on-denial policy for an unattended market sweep.
      if(denied&&!(batch.managedRecovery&&(paperScope||subscribed.size))){
        state.running=false;
        throw Error(denied.provider+' HTTP '+denied.httpStatus+'，来源拒绝或限流，已停止本轮及自动重试');
      }
    }
    try {
      if(sessionChanged())return status();
      if(typeof fetchQuotes!=='function')throw Error('尚未配置报价适配器');
      validateTargets(selection);
      const plan=sweepPlan(selection,consumers);
      progress=state.progress=plan.progress;
      state.lastError=null;
      state.notice=progress.chunks>1?'分片采集中，已接收的报价逐批入库':'正在核验双源报价';
      let priorityAt=+now(),emptySlices=0;
      for(const codes of plan.chunks){
        if(interrupted())return {cancelled:true};
        if(sessionChanged())return status();
        // Keep the existing desk feed on one coherent slice during long sweeps.
        if(plan.priority.length&&progress.completed&&+now()-priorityAt>=state.intervalMs){
          await readSlice(plan.priority,true);
          priorityAt=+now();
          if(interrupted())return {cancelled:true};
          if(progress.phase==='paused')return status();
        }
        await readSlice(codes);
        if(interrupted())return {cancelled:true};
        if(progress.phase==='paused')return status();
        const last=summaries.at(-1);
        emptySlices=last.accepted+last.duplicates?0:emptySlices+1;
        if(emptySlices>=3)throw Error('连续三个分片没有可用报价，停止本轮并保留已接收结果');
        if(plan.chunks.length>1)await new Promise(resolve=>setImmediate(resolve));
      }
      if(interrupted())return {cancelled:true};
      const summary=aggregateSlices(summaries);
      progress.phase=progress.covered?'done':'failed';
      progress.elapsedMs=Date.now()-begin;
      state.rounds++;state.lastAt=stamp();state.lastRound={...summary,totalMs:progress.elapsedMs};
      if(!progress.covered){
        state.failures++;
        state.lastError=progress.errors[0]?.reason||'本轮没有有效报价';
      }else state.failures=0;
      const session=observationSession(+now(),dates);
      state.notice=session.snapshotKind==='close'?'休市期间已获取最近交易日收盘快照，仅供观察':
        session.snapshotKind==='break'?'午间休市，已获取上午收盘快照，仅供观察':
        '已分批采集，当前新鲜度以各证券的源时间为准';
      return {batch:responseBatch,summary,center:status()};
    }catch(error){
      if(interrupted())return {cancelled:true};
      if(progress){progress.phase='failed';progress.elapsedMs=Date.now()-begin;}
      state.failures++;state.lastError=error.message;state.lastAt=stamp();
      state.notice='本轮采集已中止，保留此前有效报价';
      state.lastRound={...aggregateSlices(summaries),at:state.lastAt,error:error.message};
      return {error:error.message,center:status()};
    }finally{
      state.active=false;activeController=null;
      state.effectiveIntervalMs=Math.min(60000,state.intervalMs*2**Math.min(state.failures,5));
      if(state.running&&!disposed)schedule(snapshotPhase(stamp(),calendar())==='break'?60000:state.effectiveIntervalMs);
    }
  }
  function start({codes=state.codes,scope='global'}={}){
    if(scope!=='paper-account')assertIntradayAutomationOpen(projectRoot);
    validateTargets(codes);
    if(scope==='paper-account'&&(codes.length>50||!codes.every(simulationCodeSupported)))throw Error('账户联动最多50只已适配沪深股票');
    if(state.running){
      if(state.scope==='paper-account'&&scope!=='paper-account')throw Error('请先暂停账户联动采集');
      const union=[...new Set([...state.codes,...codes])];
      if(state.scope==='paper-account'&&union.length>50)throw Error('账户联动最多50只股票');
      targets(union,{persist:state.scope!=='paper-account'});
      return status();
    }
    if(state.active)throw Error('中心正在采集，稍后启动');
    if(snapshotPhase(stamp(),calendar())!=='continuous')throw Error('当前不在已知连续交易时段；可手动获取一次检查来源');
    targets(codes,{persist:scope!=='paper-account'});
    state.scope=scope;state.running=true;state.progress=null;
    state.notice=scope==='paper-account'?'仅为显式开启的PAPER账户采集；全局分时封存开关保持原值':'统一行情中心自动采集已开启，与当前模拟账户独立';
    bump();schedule(0);return status();
  }
  function pause(){
    epoch++;state.running=false;activeController?.abort();
    if(timer)clearTimeout(timer);
    timer=null;state.nextAt=null;
    if(state.progress?.phase==='running')state.progress.phase='paused';
    state.notice='中心采集已暂停，缓存与账户数据保留';bump();return status();
  }
  // The strategy clock remains independent of a full-market sweep. Its consumer checks
  // the subscription token and trading phase again before committing through ingest().
  const shared=sharedRequests();
  async function requestQuotes(codes,{onlyProvider,signal,batchSize,fallbackCodes=codes}={}){
    validateTargets(codes);
    if(disposed||typeof fetchQuotes!=='function')throw Error('行情中心报价服务不可用');
    if(onlyProvider!==undefined&&!quoteProviders.includes(onlyProvider))throw Error('未知报价来源');
    const selection=[...codes];
    const key=JSON.stringify([selection,onlyProvider,Math.min(selection.length,batchSize??100),fallbackCodes]);
    const batch=await shared(key,signal,active=>fetchQuotes(selection,{signal:active,batchSize,onlyProvider,fallbackCodes}));
    if(disposed||signal?.aborted)throw Error('行情采集已取消');
    if(batch?.schema!=='paper.quote-batch.v1'||!Array.isArray(batch.providers))throw Error('报价适配器没有返回有效批次');
    return {...batch,codes:selection};
  }
  async function once({codes=state.codes,background=false,isolated=false}={}){
    if(state.running||state.active)throw Error('中心已有采集任务，无需重复请求');
    if(isolated)validateTargets(codes);else targets(codes);
    const task=cycle({selection:codes,isolated});
    if(background&&codes.length>SLICE_SIZE){
      task.catch(()=>{});
      return {queued:true,center:status()};
    }
    const result=await task;
    return result.center?{...result,center:status()}:result;
  }
  function subscribe(id,fn,{codes=[]}={}){if(typeof id!=='string'||typeof fn!=='function')throw Error('行情消费者无效');consumers.set(id,{fn,delivered:0,codes:[...codes]});return()=>consumers.delete(id);}
  function history(){return db.prepare('SELECT summary FROM batches ORDER BY id DESC LIMIT 20').all().map(r=>JSON.parse(r.summary));}
  const findQuote=db.prepare('SELECT payload FROM quotes WHERE security_id=? AND provider=?');
  function cachedBatch(codes=state.codes,{currentOnly=false}={}){
    const receipt=lastReceipts.get(codes[0])?.receipt;
    const coherent=!!receipt&&codes.every(code=>lastReceipts.get(code)?.receipt===receipt);
    const providers=quoteProviders.map(provider=>{
      const rows=codes.map(code=>{
        if(currentOnly&&!coherent)return null;
        const id=security(code)?.id;
        const row=id&&findQuote.get(id,provider);
        if(!row)return null;
        const q=JSON.parse(row.payload);
        if(currentOnly&&lastReceipts.get(code).times.get(provider)!==q.source_time)return null;
        return q;
      }).filter(Boolean);
      return {provider,data:rows,receivedAt:rows.map(q=>q.receivedAt).sort().at(-1)||stamp(),fromCache:true};
    });
    return {schema:'paper.quote-batch.v1',codes:[...codes],receivedAt:providers.map(p=>p.receivedAt).sort().at(-1),providers,brokerExecutionAllowed:false};
  }
  return {status,master,universe,requestQuotes,security,upsertMaster,syncLibrary,validateRegistryCandidate,importRegistry,rollbackRegistry,registryStatus,latest,history,ingest,cachedBatch,start,pause,once,cycle,subscribe,dispose(){if(disposed)return;pause();disposed=true;consumers.clear();db.close();}};
}
