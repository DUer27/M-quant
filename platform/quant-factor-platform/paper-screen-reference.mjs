import {warehousePath} from './warehouse-paths.mjs';
import {existsSync,readFileSync,statSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {readCoreSnapshot} from './backtest/core-data.mjs';

const schema='paper.screen-reference.v1';
export function screenDirectory(root,universe='csi300'){
  const dir=warehousePath(root,'screenSync');
  if(universe==='csi300')return dir;
  if(universe==='csi500')return join(dir,'csi500');
  throw Error('未支持的指数成分同步范围');
}
const snapshotPath=(root,id,universe)=>join(screenDirectory(root,universe),'snapshots',id+'.json');
const manifestPath=(root,universe)=>join(screenDirectory(root,universe),'manifest.json');
const read=path=>JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
const idValid=id=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id);
export function syncFingerprint(root,fingerprint,universe='csi300'){
  const file=manifestPath(root,universe);
  let id;
  try{id=read(file).snapshotId;}catch{}
  return [fingerprint(file),idValid(id)?fingerprint(snapshotPath(root,id,universe)):null];
}

export function readSupplement(root,universe='csi300'){
  const file=manifestPath(root,universe);
  if(!existsSync(file))return null;
  const manifest=read(file),id=manifest.snapshotId;
  if(manifest.schema!==schema||!idValid(id))throw Error('策略同步清单无效');
  const path=snapshotPath(root,id,universe);
  if(statSync(path).size>64*1024*1024)throw Error('策略同步文件过大');
  const data=readFileSync(path);
  if(createHash('sha256').update(data).digest('hex')!==id)throw Error('策略同步数据 SHA-256 校验失败');
  const snapshot=JSON.parse(data);
  if(snapshot.schema!==schema||snapshot.source!=='baostock'||snapshot.universe?.id!==universe||
    snapshot.universe.expectedMemberCount!==(universe==='csi500'?500:300)||!snapshot.stocks||!snapshot.memberships||
    !snapshot.period?.end||snapshot.period.end!==manifest.period?.end||!snapshot.memberships[snapshot.period.end])
    throw Error('策略同步数据来源或区间不符');
  if(universe==='csi500')validateCsi500(snapshot);
  return {manifest,snapshot};
}

// Recheck the pinned content without allocating a second in-memory copy of every stock and bar.
export function verifySupplement(root,universe,snapshotId,end){
  const manifest=read(manifestPath(root,universe));
  if(!idValid(snapshotId)||manifest.schema!==schema||manifest.snapshotId!==snapshotId||manifest.period?.end!==end)
    throw Error('原策略复权证据在筛选期间变化');
  const path=snapshotPath(root,snapshotId,universe);
  if(statSync(path).size>64*1024*1024||createHash('sha256').update(readFileSync(path)).digest('hex')!==snapshotId)
    throw Error('策略同步数据 SHA-256 校验失败');
}

function validateCsi500(snapshot){
  const {memberships,stocks,period,benchmark}=snapshot;
  const days=Object.keys(memberships).sort();
  if(days[0]!==period.start||days.at(-1)!==period.end||benchmark?.parameters?.code!=='sh.000905'||
    benchmark.errorCode!=='0'||!Array.isArray(benchmark.rows))throw Error('中证500基准或成分区间不符');
  const index=new Map(benchmark.rows.map(row=>[row.date,row]));
  const states=new Map();
  for(const day of days){
    const bar=index.get(day),members=memberships[day]?.members;
    if(bar?.code!=='sh.000905'||!Number.isFinite(+bar.close)||+bar.close<=0||!Array.isArray(members)||
      members.length!==500||new Set(members.map(row=>row.code.slice(3))).size!==500)throw Error(day+' 中证500成分或基准不完整');
    for(const {code,updateDate} of members){
      const stock=stocks[code.slice(3)];
      if(!/^(sh|sz)\.\d{6}$/.test(code)||!/^\d{4}-\d\d-\d\d$/.test(updateDate)||updateDate>day||stock?.security!==code||
        !Array.isArray(stock.adjustments)||stock.evidence?.adjustments?.parameters?.end_date!==period.end)
        throw Error(day+' 中证500证券身份或复权记录无效');
      if(!states.has(code))states.set(code,new Map(stock.bars.map(row=>[row.date,row])));
      const state=states.get(code).get(day);
      if(state?.code!==code||state.adjustflag!=='3'||!['0','1'].includes(state.tradestatus)||!['0','1'].includes(state.isST))
        throw Error(day+' 中证500交易状态不完整');
    }
  }
}

// The archived research snapshot remains immutable and keeps its original formula inputs.
export function referenceForDay(root,day,universe='csi300'){
  const synced=readSupplement(root,universe);
  if(synced?.snapshot.memberships[day])return synced;
  if(universe==='csi500')throw Error(day+' 缺少已核验中证500成分与复权数据');
  return readCoreSnapshot(root);
}

export function paperWindow(meta,bars,expected,code){
  const published=new Map(bars.map(row=>[row.d,row]));
  const missing=[];
  const states=new Map(meta.bars.map(row=>[row.date,row]));
  const rows=[];
  for(const day of expected){
    const row=published.get(day),state=states.get(day);
    if(row){rows.push(row);continue;}
    if(!rows.length&&!state)continue;
    if(!state||state.tradestatus!=='0'||state.code!==meta.security||meta.security.slice(3)!==code||
      !['',0,'0'].includes(state.volume)||!['',0,'0'].includes(state.amount)||
      !['open','high','low','close'].every(k=>Number.isFinite(+state[k])&&+state[k]>0))
      throw Error('历史交易日缺少已核验日K或停牌记录');
    rows.push({d:day,o:+state.open,h:+state.high,l:+state.low,c:+state.close,volume_shares:0,amount:0});
    missing.push(day);
  }
  return {rows,suspensions:missing};
}

export function joinPaperRows(meta,visible,code){
  const states=new Map(meta.bars.map(row=>[row.date,row]));
  const security=meta.security;
  if(!/^(sh|sz)\.\d{6}$/.test(security)||security.slice(3)!==code||states.size!==meta.bars.length)
    throw Error('交易状态证券身份或日期异常');
  if(meta.adjustments.some(e=>e.code!==security||!/^\d{4}-\d\d-\d\d$/.test(e.dividOperateDate)||
    !Number.isFinite(Number(e.backAdjustFactor))||Number(e.backAdjustFactor)<=0))throw Error('复权因子身份或数值无效');
  return visible.map(row=>{
    const state=states.get(row.d);
    if(!state||state.code!==security||state.adjustflag!=='3'||!['0','1'].includes(state.tradestatus)||!['0','1'].includes(state.isST))
      throw Error('缺少对应日期的交易状态');
    if(state.tradestatus==='1'&&(!(Number(state.close)>0)||Math.abs(Number(state.close)-row.c)>.010001))
      throw Error('模拟盘与状态来源的未复权收盘价不符');
    return {...state,open:row.o,high:row.h,low:row.l,close:row.c,volume:row.volume_shares,amount:row.amount};
  });
}
