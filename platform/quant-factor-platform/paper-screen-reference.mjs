import {existsSync,readFileSync,statSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {readCoreSnapshot} from './backtest/core-data.mjs';

const schema='paper.screen-reference.v1';
const directory=root=>join(root,'outputs/live-market-data/paper-screen-sync');
const snapshotPath=(root,id)=>join(directory(root),'snapshots',id+'.json');
const manifestPath=root=>join(directory(root),'manifest.json');
const read=path=>JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
const idValid=id=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id);
export function syncFingerprint(root,fingerprint){
  const file=manifestPath(root);
  let id;
  try{id=read(file).snapshotId;}catch{}
  return [fingerprint(file),idValid(id)?fingerprint(snapshotPath(root,id)):null];
}

export function readSupplement(root){
  const file=manifestPath(root);
  if(!existsSync(file))return null;
  const manifest=read(file),id=manifest.snapshotId;
  if(manifest.schema!==schema||!idValid(id))throw Error('策略同步清单无效');
  const path=snapshotPath(root,id);
  if(statSync(path).size>64*1024*1024)throw Error('策略同步文件过大');
  const data=readFileSync(path);
  if(createHash('sha256').update(data).digest('hex')!==id)throw Error('策略同步数据 SHA-256 校验失败');
  const snapshot=JSON.parse(data);
  if(snapshot.schema!==schema||snapshot.source!=='baostock'||snapshot.universe?.id!=='csi300'||
    snapshot.universe.expectedMemberCount!==300||!snapshot.stocks||!snapshot.memberships||
    !snapshot.period?.end||snapshot.period.end!==manifest.period?.end||!snapshot.memberships[snapshot.period.end])
    throw Error('策略同步数据来源或区间不符');
  return {manifest,snapshot};
}

// The archived research snapshot remains immutable and keeps its original formula inputs.
export function referenceForDay(root,day){
  const synced=readSupplement(root);
  if(synced?.snapshot.memberships[day])return synced;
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
