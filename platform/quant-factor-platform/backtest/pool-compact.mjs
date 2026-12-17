import {createHash} from 'node:crypto';
import {openSync,readSync,fstatSync,closeSync,statSync} from 'node:fs';
import {poolBlocked} from './pool-adapter.mjs';

// 只索引两类大字典。原件、原字段与交易日键仍由同一版本的策略校验器读取。
const CHUNK=512*1024, MAX_RECORD=8*1024*1024;
export const compactPool=Symbol('compactPool');
function requireInput(ok,message='策略快照 JSON 结构异常'){
  if(!ok)throw poolBlocked(message);
}
const identity=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');
function readRange(fd,start,end){
  const n=end-start;
  requireInput(n>0&&n<=MAX_RECORD,'策略输入单条记录为空或超过低内存读取上限');
  const bytes=Buffer.allocUnsafe(n);
  for(let pos=0;pos<n;){
    const got=readSync(fd,bytes,pos,n-pos,start+pos);
    requireInput(got,'策略输入被截断');
    pos+=got;
  }
  return bytes.toString('utf8');
}

// 用原始字节偏移分隔记录，跨块的转义、UTF-8 多字节、嵌套字符串均不拆开。
function indexFile(fd,id){
  const records=new Map(),groups=new Set(['stocks','factorSnapshots']);
  const chunk=Buffer.allocUnsafe(CHUNK),hash=createHash('sha256');
  let offset=0,depth=0,inString=false,escaped=false,group=null,key=null,from=0,ended=false;
  const space=b=>b===32||b===9||b===10||b===13;
  for(;;){
    const n=readSync(fd,chunk,0,chunk.length,offset);
    if(!n)break;
    hash.update(chunk.subarray(0,n));
    for(let i=0;i<n;i++){
      const b=chunk[i],at=offset+i;
      if(inString){
        if(escaped)escaped=false;
        else if(b===92)escaped=true;
        else if(b===34)inString=false;
        continue;
      }
      if(!depth){
        if(space(b))continue;
        requireInput(!ended&&b===123);
        depth=1;from=at+1;continue;
      }
      if(b===34){inString=true;continue;}
      if(b===123||b===91){
        if(depth===1&&groups.has(key)){
          requireInput(b===123&&!records.has(key)&&!readRangeOptional(fd,from,at).trim());
          group=new Map();records.set(key,group);from=at+1;key=null;
        }
        depth++;continue;
      }
      const target=group||records;
      if(depth===(group?2:1)){
        if(b===58){
          requireInput(key===null&&at-from<8192);
          key=JSON.parse(readRange(fd,from,at));
          requireInput(typeof key==='string'&&!target.has(key),'快照键重复或无效');
          from=at+1;continue;
        }
        if(b===44||b===125){
          if(key===null){
            requireInput(b===125&&!target.size&&!readRangeOptional(fd,from,at).trim());
          }else if(key===false){
            requireInput(!readRangeOptional(fd,from,at).trim());
          }else{
            requireInput(at>from&&at-from<=MAX_RECORD,'策略输入记录过大或损坏');
            target.set(key,[from,at]);
          }
          from=at+1;key=null;
          if(b===125&&group){group=null;key=false;}
        }
      }
      if(b===125||b===93){
        depth--;
        if(!depth){requireInput(b===125);ended=true;}
      }
    }
    offset+=n;
  }
  requireInput(hash.digest('hex')===id,'策略输入SHA-256不匹配');
  requireInput(ended&&!depth&&!inString&&records.get('stocks') instanceof Map&&records.get('factorSnapshots') instanceof Map);
  return records;
}
function readRangeOptional(fd,a,b){return a===b?'':readRange(fd,a,b);}

export function readCompactPool(file,id){
  const fd=openSync(file,'r'),snapshot=Object.create(null);
  try{
    const initial=identity(fstatSync(fd,{bigint:true}));
    const check=s=>requireInput(identity(s)===initial,'读取期间策略快照发生变化');
    const records=indexFile(fd,id);
    function get(entry){
      const handle=openSync(file,'r');
      try{
        check(fstatSync(handle,{bigint:true}));
        const value=JSON.parse(readRange(handle,...entry));
        check(fstatSync(handle,{bigint:true}));
        return value;
      }finally{closeSync(handle);}
    }
    for(const [name,entry] of records){
      if(!(entry instanceof Map)){snapshot[name]=JSON.parse(readRange(fd,...entry));continue;}
      const group=snapshot[name]=Object.create(null);
      for(const [key,range] of entry){
        if(name==='stocks'){
          // 股票静态资料保留一次，原价行情只在逐只核验时读入。
          Object.defineProperty(group,key,{enumerable:true,configurable:true,get(){
            const row=get(range),bars=row.bars;
            delete row.bars;
            Object.defineProperty(row,'bars',{enumerable:true,get:()=>get(range).bars});
            Object.defineProperty(group,key,{value:row,enumerable:true});
            firstBars.set(row,bars);
            return row;
          }});
        }else{
          Object.defineProperty(group,key,{enumerable:true,get:()=>get(range)});
        }
      }
    }
    check(fstatSync(fd,{bigint:true}));
    Object.defineProperty(snapshot,compactPool,{value:()=>check(statSync(file,{bigint:true}))});
    return snapshot;
  }finally{closeSync(fd);}
}
const firstBars=new WeakMap();
export function takeStockBars(stock){
  if(!firstBars.has(stock))return stock.bars;
  const rows=firstBars.get(stock);
  firstBars.delete(stock);
  return rows;
}

// 核验每一行后按列保留撮合、估值、日内规则所需字段。保留双精度，不对价格或数量取整。
const prices=['open','high','low','close','preclose','volume','amount','limitUp','limitDown'];
const flags=['tradestatus','isST','limitStatus','ruleEvidence','ruleAvailableAt','listedSessions'];
export function compactBarTable(indices,code){
  const length=indices.size;
  const values=new Float64Array(length*prices.length);
  const seen=new Uint16Array(length),refs=new Uint16Array(length*flags.length);
  const lookup=new Map(),strings=[];
  function save(date,row){
    const i=indices.get(date);
    seen[i]=1;
    for(let j=0;j<prices.length;j++){
      const n=row[prices[j]];
      if(n===undefined)continue;
      if(typeof n!=='number')throw poolBlocked('低内存行情数值字段类型不符 '+prices[j]);
      values[i*prices.length+j]=n;
      seen[i]|=2<<j;
    }
    for(let j=0;j<flags.length;j++){
      const value=row[flags[j]];
      if(!lookup.has(value))lookup.set(value,strings.push(value)-1);
      requireInput(strings.length<=65535);
      refs[i*flags.length+j]=lookup.get(value);
    }
  }
  const table=new Proxy(Object.create(null),{get(_,date){
    const i=indices.get(date);
    if(i===undefined||!seen[i])return undefined;
    const row={code,date,adjustflag:'3'};
    for(let j=0;j<prices.length;j++)if(seen[i]&(2<<j))row[prices[j]]=values[i*prices.length+j];
    for(let j=0;j<flags.length;j++)row[flags[j]]=strings[refs[i*flags.length+j]];
    return row;
  }});
  return {table,save};
}
