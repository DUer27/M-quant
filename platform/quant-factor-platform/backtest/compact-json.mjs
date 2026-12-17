import {createHash,randomUUID} from 'node:crypto';
import {openSync,closeSync,mkdirSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {dirname} from 'node:path';

// 按顶层记录分段，保持普通 JSON 数据的键序、字符串转义和散列口径。
function chunks(value,consume){
  let buf='';
  const emit=text=>{
    buf+=text;
    if(buf.length>65536){consume(buf);buf='';}
  };
  function array(rows){
    emit('[');
    for(let i=0;i<rows.length;i++){
      if(i)emit(',');
      emit(JSON.stringify(rows[i])??'null');
    }
    emit(']');
  }
  if(Array.isArray(value))array(value);
  else if(value&&typeof value==='object'&&!value.toJSON){
    emit('{');
    let first=true;
    for(const key of Object.keys(value)){
      const v=value[key],isArray=Array.isArray(v);
      const text=isArray?null:JSON.stringify(v);
      if(text===undefined)continue;
      if(!first)emit(',');
      first=false;emit(JSON.stringify(key)+':');
      if(isArray)array(v);else emit(text);
    }
    emit('}');
  }else emit(JSON.stringify(value));
  if(buf)consume(buf);
}
export function hashCompactJson(value){
  const h=createHash('sha256');
  chunks(value,b=>h.update(b));
  return h.digest('hex');
}
export function atomicCompactJson(path,value){
  mkdirSync(dirname(path),{recursive:true});
  const temp=path+'.'+randomUUID()+'.tmp';
  const fd=openSync(temp,'wx');
  try{
    try{chunks(value,b=>writeFileSync(fd,b));}finally{closeSync(fd);}
    renameSync(temp,path);
  }catch(e){try{unlinkSync(temp);}catch{}throw e;}
}
