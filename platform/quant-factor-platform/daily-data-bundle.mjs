import {readFileSync,writeFileSync,mkdirSync,existsSync,renameSync,unlinkSync,openSync,closeSync,fsyncSync,statSync,linkSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
import {readDailyUpdate,mergeDailyUpdate} from './paper-daily-update.mjs';
import {validateUnifiedHistory} from './paper-unified-history.mjs';
import {readDailyCompletion,completedDailySummary} from './daily-completion.mjs';
import {expectedDailyDate} from './market-data.mjs';

const DEFAULT=fileURLToPath(new URL('../../data-bundles/paper-unified-history/daily/',import.meta.url));
const HEX=/^[a-f0-9]{64}$/,CODE=/^\d{6}$/;
const allowed=/^(?:overlays\/\d{6}\.[a-f0-9]{64}\.json|receipts\/\d{4}-\d{2}-\d{2}-\d{6}\.json|metadata\/(?:publication|results|completed|universe|rollout|calendar)\.json)$/;
const extras=['amount','turnoverRate','after_hours_volume_shares','afterHoursAmount','previous_close','change_amount','change_pct','amplitude_pct','official_previous_close'];
const hash=data=>createHash('sha256').update(data).digest('hex');
export const canonical=value=>JSON.stringify(value,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(key=>[key,v[key]])):v);
const read=file=>JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const demand=(ok,message)=>{if(!ok)throw Error(message);};
const day=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
const tryRead=(file,fallback=null)=>{try{return read(file);}catch(e){if(e.code==='ENOENT')return fallback;throw e;}};
export function durableWrite(file,data,{exclusive=false}={}){
  mkdirSync(dirname(file),{recursive:true});const temp=file+'.'+randomUUID()+'.tmp';let fd;
  try{
    fd=openSync(temp,'wx');writeFileSync(fd,data);fsyncSync(fd);closeSync(fd);fd=null;
    // Publish a fully written immutable object without replacing a concurrent install.
    try{if(exclusive)linkSync(temp,file);else renameSync(temp,file);}
    catch(error){
      if(!['EEXIST','EPERM','EBUSY'].includes(error.code)||!existsSync(file))throw error;
      if(hash(readFileSync(file))!==hash(data))throw error;
    }
  }finally{if(fd!=null)closeSync(fd);if(existsSync(temp))unlinkSync(temp);}
}
const atomic=(file,data)=>durableWrite(file,JSON.stringify(data));
function immutable(file,data){if(existsSync(file)){demand(hash(readFileSync(file))===hash(data),'已有不可变数据文件校验不符：'+file);return;}durableWrite(file,data,{exclusive:true});}
function baseAt(runtime,code){const file=join(runtime,'unified-history',code+'.json');try{const bytes=readFileSync(file);return {base:JSON.parse(bytes),sha:hash(bytes)};}catch(e){if(e.code==='ENOENT')return {base:null,sha:null};throw e;}}
function proofFiles(publication){return Object.entries(publication.codes).flatMap(([code,row])=>{demand(CODE.test(code)&&row.fingerprint,'核验回执股票无效');return [...(row.fingerprint.base?[{path:'unified-history/'+code+'.json',sha256:row.fingerprint.base}]:[]),...(row.fingerprint.overlay?[{path:'daily-updates/overlays/'+code+'.'+row.fingerprint.overlay+'.json',sha256:row.fingerprint.overlay}]:[])];});}
function saveProof(runtime,publication,snapshotId){const files=Object.fromEntries(proofFiles(publication).map(row=>{const s=statSync(join(runtime,row.path));return [row.path,{sha256:row.sha256,bytes:s.size,mtime:s.mtimeMs}];}));atomic(join(runtime,'daily-bundle/local-proof.json'),{schema:'mquant.daily-bundle-proof.v1',snapshot_id:snapshotId,publication_sha256:hash(readFileSync(join(runtime,'paper-market/daily-records.json'))),files});}
function proofMatches(runtime,publication,snapshotId){try{const proof=read(join(runtime,'daily-bundle/local-proof.json'));if(proof.schema!=='mquant.daily-bundle-proof.v1'||proof.snapshot_id!==snapshotId||proof.publication_sha256!==hash(readFileSync(join(runtime,'paper-market/daily-records.json'))))return false;const files=proofFiles(publication);return Object.keys(proof.files||{}).length===files.length&&files.every(row=>{const s=statSync(join(runtime,row.path)),prior=proof.files[row.path];return prior?.sha256===row.sha256&&prior.bytes===s.size&&prior.mtime===s.mtimeMs;});}catch{return false;}}
function closure(runtime,now){const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(now),calendar=tryRead(join(runtime,'calendar.json'),{dates:[]});return {today,closed:expectedDailyDate(calendar.dates||[],now,'16:30'),calendar};}

// Only semantic additions relative to the immutable base are distributed.
// Exact row equivalence is verified before a compact overlay can be archived.
export function compactPublished(base,saved,code,fingerprint,checkedThrough){
  const prior=new Map((base?.rows||[]).map(row=>[row.d,row]));
  const rows=saved.rows.filter(row=>{const old=prior.get(row.d);return !old||extras.some(key=>old[key]==null&&row[key]!=null);});
  if(!rows.length){demand(canonical(base.rows)===canonical(saved.rows),'空增量不能重现已发布历史');return null;}
  const content={code,base_sha256:fingerprint.base,checked_through:checkedThrough,rows};
  const overlay={schema:'mquant.daily-update-overlay.v1',name:saved.name,adjust:'none',volume_unit:'shares',amount_unit:'yuan',target_start:saved.target_start,...content,
    run_id:'portable-'+hash(canonical(content)).slice(0,24)};
  demand(canonical(mergeDailyUpdate(base,overlay,code).rows)===canonical(saved.rows),'压缩增量与已发布日K不一致：'+code);
  return overlay;
}

export function captureDailyBundle({projectRoot,bundleDirectory=DEFAULT,now=()=>new Date(),onProgress=()=>{}}={}){
  const runtime=join(projectRoot,'outputs/live-market-data'),folder=join(runtime,'all-market-daily'),completed=readDailyCompletion(runtime);
  demand(completed,'没有完整保存的核验轮次，不能归档未完成进度');
  const sourceBytes=readFileSync(join(runtime,'paper-market/daily-records.json')),sourcePublication=JSON.parse(sourceBytes);
  demand(sourcePublication.schema==='mquant.paper-daily-records.v1'&&sourcePublication.last_run===completed.run_id,'核验结果与发布回执不属于同一轮，等待发布完成');
  const {today,closed,calendar}=closure(runtime,now());demand(closed&&sourcePublication.target<=closed,'尚未闭合的交易日不能归档');
  const baseDescriptor=read(join(bundleDirectory,'../bundle.json')),results=read(join(folder,'results.json'));
  demand(completed.run_id===results.run_id,'归档前核验结果发生变化');
  const files=[],portable=structuredClone(sourcePublication),portableFingerprints=new Map();let group=[],size=0;
  const parts=[];
  const flush=()=>{
    if(!group.length)return;const raw=Buffer.from(JSON.stringify({files:group})),bytes=gzipSync(raw,{level:6}),sha=hash(bytes),file='objects/'+sha+'.json.gz';
    demand(bytes.length<24*1024*1024&&raw.length<32*1024*1024,'日K增量分包超限');immutable(join(bundleDirectory,file),bytes);
    parts.push({file,sha256:sha,bytes:bytes.length,uncompressed_bytes:raw.length,files:group.map(row=>({path:row.path,sha256:hash(row.text),bytes:Buffer.byteLength(row.text)}))});group=[];size=0;
  };
  const add=(path,value)=>{demand(allowed.test(path),'拒绝归档非行情文件');const text=JSON.stringify(value),length=Buffer.byteLength(text);demand(length>0&&length<=12*1024*1024,'日K增量单文件超限');if(size+length>14*1024*1024)flush();group.push({path,text});size+=length;files.push(path);};
  const entries=Object.entries(sourcePublication.codes).sort(([a],[b])=>a.localeCompare(b));demand(entries.length>0&&entries.length<=8000,'已发布股票数无效');
  for(let i=0;i<entries.length;i++){
    const [code,receipt]=entries[i];demand(CODE.test(code)&&receipt.fingerprint&&day(receipt.checked_through),'已发布回执无效');
    const {base,sha}=baseAt(runtime,code);demand(sha===receipt.fingerprint.base,'归档时基包哈希改变：'+code);
    const saved=readDailyUpdate(runtime,code,base,{fingerprint:receipt.fingerprint});
    const rows=validateUnifiedHistory(saved,code,today,{closedThrough:closed});demand(rows.length===receipt.rows&&rows.at(-1).d===receipt.data_date&&rows.at(-1).d<=receipt.checked_through,'发布回执与实际日K不符：'+code);
    const overlay=compactPublished(base,saved,code,receipt.fingerprint,receipt.checked_through),payload=overlay?JSON.stringify(overlay):null;
    const fingerprint={base:sha,overlay:payload?hash(payload):null};portableFingerprints.set(code,fingerprint);
    if(overlay)add('overlays/'+code+'.'+fingerprint.overlay+'.json',overlay);
    const evidence='daily-bundle/receipts/'+receipt.checked_through+'-'+code+'.json';
    portable.codes[code]={...receipt,fingerprint,evidence,source_fingerprint:receipt.fingerprint,rows_sha256:hash(canonical(saved.rows))};
    add('receipts/'+receipt.checked_through+'-'+code+'.json',{code,name:receipt.name,state:'fresh',data_date:receipt.data_date,rows:receipt.rows,fingerprint,evidence,
      source_fingerprint:receipt.fingerprint,source_run_id:receipt.run_id,source_evidence:receipt.evidence,portable:true,reused:true,added_bars:0,filled_fields:0});
    if((i+1)%100===0||i===entries.length-1)onProgress({processed:i+1,total:entries.length});
  }
  const portableResults={...results,stocks:results.stocks.map(row=>({...row,source_fingerprint:row.fingerprint,
    fingerprint:row.state==='fresh'?portableFingerprints.get(row.code):null,
    ...(row.state==='fresh'?{evidence:'daily-bundle/receipts/'+results.expected_date+'-'+row.code+'.json'}:{})}))};
  for(const row of portableResults.stocks)if(row.state==='fresh')demand(row.fingerprint&&portable.codes[row.code].checked_through===results.expected_date,'通过记录没有对应的已发布版本');
  add('metadata/publication.json',portable);add('metadata/results.json',portableResults);add('metadata/completed.json',completed);
  add('metadata/calendar.json',calendar);add('metadata/universe.json',read(join(folder,'universe.json')));add('metadata/rollout.json',tryRead(join(folder,'rollout.json'),{}));flush();
  demand(hash(readFileSync(join(runtime,'paper-market/daily-records.json')))===hash(sourceBytes)&&read(join(folder,'results.json')).run_id===completed.run_id,'打包期间发布版本变化，保留上次数据包');
  const descriptor={schema:'mquant.daily-data-bundle.v1',base_bundle_id:baseDescriptor.id,base_descriptor_sha256:hash(canonical(baseDescriptor)),
    source_run_id:completed.run_id,source_publication_sha256:hash(sourceBytes),target:sourcePublication.target,completed_at:completed.finished_at,
    stocks:entries.length,latest_stocks:sourcePublication.last_codes.length,coverage:completed.coverage,contains_accounts:false,contains_credentials:false,contains_raw_responses:false,
    parts,total_bytes:parts.reduce((n,p)=>n+p.bytes,0),files:files.length};
  const bytes=Buffer.from(JSON.stringify(descriptor)),id=hash(bytes),manifest='snapshots/'+id+'.json';immutable(join(bundleDirectory,manifest),bytes);
  const pointer={schema:'mquant.daily-data-pointer.v1',snapshot_id:id,manifest,manifest_sha256:id,source_run_id:completed.run_id,target:descriptor.target,stocks:descriptor.stocks,bytes:descriptor.total_bytes};
  atomic(join(bundleDirectory,'latest.json'),pointer);
  saveProof(runtime,sourcePublication,id);
  const status={state:'saved',snapshot_id:id,source_run_id:completed.run_id,target:descriptor.target,stocks:descriptor.stocks,bytes:descriptor.total_bytes,saved_at:now().toISOString(),distribution:'git_push_required'};
  atomic(join(runtime,'daily-bundle/archive-status.json'),status);return status;
}

function loadBundle(directory){
  const pointer=read(join(directory,'latest.json'));
  demand(pointer.schema==='mquant.daily-data-pointer.v1'&&HEX.test(pointer.snapshot_id)&&pointer.manifest==='snapshots/'+pointer.snapshot_id+'.json'&&pointer.manifest_sha256===pointer.snapshot_id,'日K增量包指针无效');
  const bytes=readFileSync(join(directory,pointer.manifest));demand(bytes.length<8*1024*1024&&hash(bytes)===pointer.manifest_sha256,'日K增量清单SHA-256不符');
  const d=JSON.parse(bytes),base=read(join(directory,'../bundle.json'));
  demand(d.schema==='mquant.daily-data-bundle.v1'&&d.contains_accounts===false&&d.contains_credentials===false&&d.contains_raw_responses===false&&d.base_bundle_id===base.id&&d.base_descriptor_sha256===hash(canonical(base)),'日K增量基包身份或内容声明不符');
  demand(day(d.target)&&Number.isSafeInteger(d.stocks)&&d.stocks>0&&d.stocks<=8000&&Array.isArray(d.parts)&&d.parts.length>0&&d.parts.length<=256,'日K增量范围无效');
  const members=new Map(),parts=new Set();let total=0,inflated=0;
  for(const p of d.parts){demand(p.file==='objects/'+p.sha256+'.json.gz'&&HEX.test(p.sha256)&&!parts.has(p.file)&&Number.isSafeInteger(p.bytes)&&p.bytes>0&&p.bytes<24*1024*1024&&Number.isSafeInteger(p.uncompressed_bytes)&&p.uncompressed_bytes>0&&p.uncompressed_bytes<32*1024*1024&&Array.isArray(p.files),'日K增量分包路径或大小无效');parts.add(p.file);total+=p.bytes;inflated+=p.uncompressed_bytes;
    for(const f of p.files){demand(allowed.test(f.path)&&!members.has(f.path)&&HEX.test(f.sha256)&&Number.isSafeInteger(f.bytes)&&f.bytes>0&&f.bytes<=12*1024*1024,'日K增量文件路径、大小或哈希无效');members.set(f.path,f);}}
  demand(total===d.total_bytes&&inflated<512*1024*1024&&members.size===d.files,'日K增量总大小或文件数不符');
  const content=new Map();
  for(const p of d.parts){const packed=readFileSync(join(directory,p.file));demand(packed.length===p.bytes&&hash(packed)===p.sha256,'日K增量分包SHA-256不符');const raw=gunzipSync(packed,{maxOutputLength:32*1024*1024});demand(raw.length===p.uncompressed_bytes,'日K增量解压长度不符');const decoded=JSON.parse(raw);demand(Array.isArray(decoded.files)&&decoded.files.length===p.files.length,'日K增量分包文件数不符');
    for(const row of decoded.files){const f=members.get(row.path);demand(f&&p.files.some(item=>item.path===row.path)&&!content.has(row.path)&&typeof row.text==='string'&&Buffer.byteLength(row.text)===f.bytes&&hash(row.text)===f.sha256,'日K增量文件SHA-256不符');content.set(row.path,row.text);}}
  demand(content.size===members.size,'日K增量文件不完整');return {pointer,descriptor:d,content};
}

export function initializeDailyDataBundle({projectRoot,bundleDirectory=DEFAULT,checkOnly=false,now=()=>new Date()}={}){
  if(!existsSync(join(bundleDirectory,'latest.json')))return {state:'not_provided',message:'尚无随仓库分发的日K增量包'};
  try{
    const {pointer,descriptor:d,content}=loadBundle(bundleDirectory),runtime=join(projectRoot,'outputs/live-market-data'),folder=join(runtime,'all-market-daily');
    const get=name=>{const text=content.get('metadata/'+name+'.json');demand(text,'日K增量元数据缺失：'+name);return JSON.parse(text);};
    const incoming=get('publication'),results=get('results'),completed=get('completed'),universe=get('universe'),rollout=get('rollout'),summary=completedDailySummary(completed,results),library=read(join(projectRoot,'platform/quant-factor-platform/config/stock-library.json'));
    const calendar=get('calendar'),localCalendar=tryRead(join(runtime,'calendar.json'),{dates:[]});
    demand(Array.isArray(calendar.dates)&&calendar.dates.length>0&&calendar.dates.length<=50000&&calendar.dates.every(day)&&Array.isArray(localCalendar.dates)&&localCalendar.dates.every(day),'日K增量交易日历无效');
    const dates=[...new Set([...calendar.dates,...localCalendar.dates])].sort(),today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(now()),closed=expectedDailyDate(dates,now(),'16:30');
    demand(closed&&d.target<=closed,'日K增量交易日尚未闭合或本机交易日历不足');
    demand(summary&&summary.run_id===d.source_run_id&&summary.checked_date===d.target&&incoming.schema==='mquant.paper-daily-records.v1'&&incoming.last_run===d.source_run_id&&incoming.target===d.target&&Object.keys(incoming.codes||{}).length===d.stocks,'日K增量核验与发布身份不一致');
    const names=new Map(library.stocks.map(row=>[row.code,row.name]));const source=tryRead(join(runtime,'paper-market/daily-records.json'));
    demand(!source||source.schema==='mquant.paper-daily-records.v1'&&source.codes&&typeof source.codes==='object'&&!Array.isArray(source.codes),'本机发布索引无效，原文件保留');
    // The producing machine keeps its original exact receipts and overlay hashes.
    if(source&&proofMatches(runtime,source,pointer.snapshot_id))return {state:'already_present',snapshot_id:pointer.snapshot_id,stocks:d.stocks,target:d.target,imported:0,message:'已核验本机文件未变，日K增量包校验通过'};
    const lock=tryRead(join(folder,'worker-lock.json'));
    if(Number.isInteger(lock?.pid)&&lock.pid>0){let alive=false;try{process.kill(lock.pid,0);alive=true;}catch(e){alive=e.code==='EPERM';}if(alive)return {state:'collection_active',message:'采集仍在运行，暂缓数据包导入；原行情保留'};}
    const plans=[],overlays=new Map();
    for(const [code,receipt]of Object.entries(incoming.codes)){
      demand(CODE.test(code)&&names.has(code)&&receipt.fingerprint&&day(receipt.checked_through)&&receipt.checked_through<=d.target,'日K增量股票或核验日期无效');
      const {base,sha}=baseAt(runtime,code);demand(sha===receipt.fingerprint.base,'本机基包与日K增量不匹配：'+code+'；原文件保留');
      let saved=base;
      if(receipt.fingerprint.overlay!==null){demand(HEX.test(receipt.fingerprint.overlay),'日K增量覆盖层哈希无效');const path='overlays/'+code+'.'+receipt.fingerprint.overlay+'.json',text=content.get(path);demand(text&&hash(text)===receipt.fingerprint.overlay,'日K增量覆盖层缺失或SHA不符');const overlay=JSON.parse(text);demand(overlay.base_sha256===sha&&overlay.checked_through===receipt.checked_through,'日K增量覆盖层绑定不一致');saved=mergeDailyUpdate(base,overlay,code);overlays.set(code,{path,text,entry:{file:path,sha256:receipt.fingerprint.overlay,as_of:saved.as_of,rows:saved.count}});}
      const rows=validateUnifiedHistory(saved,code,today,{closedThrough:closed});demand(rows.length===receipt.rows&&rows.at(-1).d===receipt.data_date&&rows.at(-1).d<=receipt.checked_through&&hash(canonical(saved.rows))===receipt.rows_sha256,'恢复日K与已核验数据不一致：'+code);
      const old=source?.codes?.[code];let preserve=false;
      if(old&&old.checked_through>=receipt.checked_through){
        try{readDailyUpdate(runtime,code,base,{fingerprint:old.fingerprint});preserve=true;}
        catch(error){const exactBackup=old.checked_through===receipt.checked_through&&(canonical(old.fingerprint)===canonical(receipt.fingerprint)||canonical(old.fingerprint)===canonical(receipt.source_fingerprint));if(error.code!=='ENOENT'||!exactBackup)throw error;}
      }
      const receiptText=content.get('receipts/'+receipt.checked_through+'-'+code+'.json');demand(receiptText,'日K增量缺少逐股核验回执');const restoredReceipt=JSON.parse(receiptText);demand(restoredReceipt.code===code&&restoredReceipt.state==='fresh'&&canonical(restoredReceipt.fingerprint)===canonical(receipt.fingerprint),'日K增量逐股回执身份不符');
      plans.push({code,receipt,preserve});
    }
    demand(incoming.last_codes.length===d.latest_stocks&&new Set(incoming.last_codes).size===incoming.last_codes.length&&incoming.last_codes.every(code=>incoming.codes[code]?.checked_through===d.target),'日K增量最新通过名单无效');
    if(checkOnly)return {state:'present',snapshot_id:pointer.snapshot_id,stocks:d.stocks,target:d.target,imported:0,needs_import:plans.filter(row=>!row.preserve).length,message:'日K增量包、实际基包及逐股数据核对通过'};
    const index=tryRead(join(runtime,'daily-updates/index.json'),{schema:'mquant.daily-update-index.v1',codes:{}});
    demand(index.schema==='mquant.daily-update-index.v1'&&index.codes&&typeof index.codes==='object','本机日增量索引无效，原文件保留');
    // All archives, all rows, and all base hashes passed before any publication changes.
    atomic(join(runtime,'calendar.json'),{...calendar,...localCalendar,dates});
    for(const item of overlays.values())immutable(join(runtime,'daily-updates',item.path),item.text);
    const publication=source?structuredClone(source):{schema:'mquant.paper-daily-records.v1',codes:{}};let imported=0;
    for(const plan of plans){
      if(plan.preserve)continue;imported++;publication.codes[plan.code]=plan.receipt;
      const overlay=overlays.get(plan.code),existing=index.codes[plan.code];
      if(!existing||!existing.as_of||existing.as_of<=plan.receipt.checked_through){if(overlay)index.codes[plan.code]=overlay.entry;else delete index.codes[plan.code];}
      const path='receipts/'+plan.receipt.checked_through+'-'+plan.code+'.json',text=content.get(path);demand(text,'缺少可恢复的核验回执');durableWrite(join(runtime,'daily-bundle',path),text);
      const destination=join(folder,'receipts',plan.receipt.checked_through+'-'+plan.code+'.json'),prior=tryRead(destination);
      if(!prior||prior.state!=='fresh')durableWrite(destination,text);
    }
    if(imported){
      const target=source?.target>d.target?source.target:d.target;publication.target=target;publication.last_run=source?.target>d.target?source.last_run:d.source_run_id;
      publication.last_codes=Object.entries(publication.codes).filter(([,row])=>row.checked_through===target).map(([code])=>code).sort();publication.updated_at=now().toISOString();publication.bundle_import={snapshot_id:pointer.snapshot_id,at:now().toISOString()};
      atomic(join(runtime,'daily-updates/index.json'),{...index,last_run:publication.last_run,updated_at:publication.updated_at});atomic(join(runtime,'paper-market/daily-records.json'),publication);
    }
    const previous=readDailyCompletion(runtime),current=tryRead(join(folder,'status.json'));
    if(!previous||previous.checked_date<completed.checked_date||previous.checked_date===completed.checked_date&&Date.parse(previous.finished_at)<Date.parse(completed.finished_at)){
      const restored={...completed,message:'已从随仓库日K增量包恢复完整核验结果；当前采集进度另行保存'};
      atomic(join(folder,'runs',completed.run_id+'.json'),restored);atomic(join(folder,'results.json'),results);
      if(!current)atomic(join(folder,'status.json'),restored);
    }
    for(const [name,value]of [['universe',universe],['rollout',rollout]])if(!existsSync(join(folder,name+'.json')))atomic(join(folder,name+'.json'),value);
    const status={state:'initialized',snapshot_id:pointer.snapshot_id,stocks:d.stocks,target:d.target,imported,preserved:plans.length-imported,installed_at:now().toISOString()};
    saveProof(runtime,imported?publication:source,pointer.snapshot_id);
    atomic(join(runtime,'daily-bundle/install.json'),status);atomic(join(runtime,'daily-bundle/archive-status.json'),{...status,state:'saved',source_run_id:d.source_run_id,bytes:d.total_bytes,saved_at:d.completed_at,distribution:'from_git'});return {...status,message:'日K增量数据与核验回执已恢复；本机更新版本和账户保留'};
  }catch(error){return {state:'failed',message:'日K增量包未恢复：'+error.message};}
}
