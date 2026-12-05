#!/usr/bin/env node
// Fill missing daily amount/turnover from Eastmoney only after code/date/volume checks.
// Missing local A-share histories are initialized from real returned bars; never synthesize pre-listing rows.
import {existsSync,readFileSync,mkdirSync,writeFileSync,renameSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';

const ROOT=dirname(dirname(fileURLToPath(import.meta.url)));
const RAW=join(ROOT,'outputs/sources/akshare/raw/a_share_daily');
const LIBRARY=join(ROOT,'platform/quant-factor-platform/config/stock-library.json');
const RUNTIME=join(process.env.M_QUANT_MARKET_DATA_DIR||join(ROOT,'outputs/live-market-data'),'daily-field-supplement');
const PROVIDER='eastmoney.push2his.kline';
const DEFAULTS={concurrency:1,intervalMs:500,timeoutMs:12000,start:null,end:null};

function argsOf(argv){
  const result={...DEFAULTS,apply:false,maxCodes:0,newOnly:false,existingOnly:false};
  for(let i=0;i<argv.length;i++){
    const value=argv[i];
    if(value==='--apply')result.apply=true;
    else if(value==='--new-only')result.newOnly=true;
    else if(value==='--existing-only')result.existingOnly=true;
    else if(value==='--max-codes')result.maxCodes=Number(argv[++i]);
    else if(value==='--concurrency')result.concurrency=Number(argv[++i]);
    else if(value==='--interval-ms')result.intervalMs=Number(argv[++i]);
    else if(value==='--timeout-ms')result.timeoutMs=Number(argv[++i]);
    else if(value==='--start')result.start=argv[++i];
    else if(value==='--end')result.end=argv[++i];
    else throw Error('未知参数：'+value);
  }
  if(!Number.isInteger(result.concurrency)||result.concurrency<1||result.concurrency>4)throw Error('--concurrency须为1—4');
  if(!Number.isInteger(result.intervalMs)||result.intervalMs<100)throw Error('--interval-ms须至少100');
  if(!Number.isInteger(result.timeoutMs)||result.timeoutMs<1000||result.timeoutMs>60000)throw Error('--timeout-ms须为1000—60000');
  if(!Number.isInteger(result.maxCodes)||result.maxCodes<0)throw Error('--max-codes须为非负整数');
  if(result.newOnly&&result.existingOnly)throw Error('--new-only与--existing-only不能同时使用');
  return result;
}

function csvRows(text){
  const output=[];let row=[],cell='',quoted=false;
  text=String(text||'').replace(/^\uFEFF/,'');
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(quoted){if(c==='"'&&text[i+1]==='"'){cell+='"';i++;}else if(c==='"')quoted=false;else cell+=c;continue;}
    if(c==='"'&&cell===''){quoted=true;continue;}
    if(c===','){row.push(cell);cell='';continue;}
    if(c==='\n'){row.push(cell.replace(/\r$/,''));if(row.some(v=>v!==''))output.push(row);row=[];cell='';continue;}
    cell+=c;
  }
  if(cell!==''||row.length){row.push(cell.replace(/\r$/,''));if(row.some(v=>v!==''))output.push(row);}
  if(!output.length)return {headers:[],rows:[]};
  const headers=output[0].map(x=>x.trim());
  const rows=output.slice(1).map(values=>Object.fromEntries(headers.map((key,index)=>[key,values[index]??''])));
  return {headers,rows};
}
const csvCell=value=>{const text=String(value??'');return /[",\r\n]/.test(text)?'"'+text.replaceAll('"','""')+'"':text;};
function csvText(headers,rows){return '\uFEFF'+headers.map(csvCell).join(',')+'\n'+rows.map(row=>headers.map(key=>csvCell(row[key])).join(',')).join('\n')+'\n';}
function atomic(path,contents){mkdirSync(dirname(path),{recursive:true});const tmp=path+'.'+randomUUID()+'.tmp';writeFileSync(tmp,contents);renameSync(tmp,path);}
const hash=text=>createHash('sha256').update(text).digest('hex');
function dateKey(value){return /^\d{4}-\d{2}-\d{2}$/.test(String(value||''))?String(value):null;}
function number(value,label,{positive=false}={}){
  if(value==null||String(value).trim()==='')throw Error(label+'缺失');
  const parsed=Number(value);if(!Number.isFinite(parsed)||(positive?parsed<=0:parsed<0))throw Error(label+'无效');return parsed;
}
function signedNumber(value,label){if(value==null||String(value).trim()==='')throw Error(label+'缺失');const parsed=Number(value);if(!Number.isFinite(parsed))throw Error(label+'无效');return parsed;}
function marketId(code){return code.startsWith('6')?'1':'0';}
function ymdInZone(date=new Date()){
  return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(date);
}
function fiveYearsAgo(day){const value=new Date(day+'T00:00:00Z');value.setUTCFullYear(value.getUTCFullYear()-5);return value.toISOString().slice(0,10);}
function normalizeKlines(payload,code,start,end){
  if(!payload?.data||String(payload.data.code||'').replace(/^0+/,'')!==String(code).replace(/^0+/,''))throw Error('来源响应代码与请求代码不符');
  const seen=new Set(),rows=[];
  for(const line of payload.data.klines||[]){
    const values=String(line).split(',');if(values.length<11)throw Error('来源日K字段不足11项');
    const [date,open,close,high,low,volume,amount,amplitude,changePct,changeAmount,turnover]=values;
    if(!dateKey(date)||date<start||date>end)continue;
    if(seen.has(date))throw Error('来源日K存在重复日期');seen.add(date);
    const row={date,open:String(number(open,'开盘价',{positive:true})),close:String(number(close,'收盘价',{positive:true})),
      high:String(number(high,'最高价',{positive:true})),low:String(number(low,'最低价',{positive:true})),volume:String(number(volume,'成交量')),
      amount:String(number(amount,'成交额')),amplitude:String(number(amplitude,'振幅')),change_pct:String(signedNumber(changePct,'涨跌幅')),
      change_amount:String(signedNumber(changeAmount,'涨跌额')),turnover:String(number(turnover,'换手率'))};
    if(Number(row.high)+1e-8<Math.max(Number(row.open),Number(row.close),Number(row.low))||Number(row.low)-1e-8>Math.min(Number(row.open),Number(row.close)))throw Error(date+' OHLC关系无效');
    rows.push(row);
  }
  return rows.sort((a,b)=>a.date.localeCompare(b.date));
}

async function fetchDaily(code,start,end,timeoutMs){
  const params=new URLSearchParams({secid:marketId(code)+'.'+code,fields1:'f1,f2,f3,f4,f5,f6',fields2:'f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61',klt:'101',fqt:'1',beg:start.replaceAll('-',''),end:end.replaceAll('-','')});
  const response=await fetch('https://push2his.eastmoney.com/api/qt/stock/kline/get?'+params.toString(),{
    headers:{'User-Agent':'Mozilla/5.0 M-quant daily history supplement','Referer':'https://quote.eastmoney.com/'},
    signal:AbortSignal.timeout(timeoutMs)
  });
  if(response.status===403||response.status===429)throw Object.assign(Error('来源限流或拒绝访问，停止新增请求'),{rateLimited:true});
  if(!response.ok)throw Error('行情源HTTP '+response.status);
  const payload=await response.json();if(payload?.data?.code===undefined)throw Error('来源未返回目标证券');
  return normalizeKlines(payload,code,start,end);
}

function currentHistoryPaths(code,marketRuntime){
  return [join(RAW,code+'.csv'),join(marketRuntime,'cache',code+'.csv'),join(marketRuntime,'history-archive/daily/sina-none',code+'.csv'),join(marketRuntime,'history-archive/daily/tencent-none',code+'.csv'),join(ROOT,'outputs/live-market-data/cache',code+'.csv'),join(ROOT,'outputs/live-market-data/history-archive/daily/sina-none',code+'.csv'),join(ROOT,'outputs/live-market-data/history-archive/daily/tencent-none',code+'.csv')];
}
function prepareTargets(config){
  const library=JSON.parse(readFileSync(LIBRARY,'utf8').replace(/^\uFEFF/,'')),end=config.end||ymdInZone(),start=config.start||fiveYearsAgo(end),runtime=process.env.M_QUANT_MARKET_DATA_DIR||join(ROOT,'outputs/live-market-data');
  const targets=[];
  for(const stock of library.stocks){
    const file=join(RAW,stock.code+'.csv');
    if(existsSync(file)){
      const original=readFileSync(file,'utf8'),parsed=csvRows(original),rows=parsed.rows.filter(row=>dateKey(row.date)&&row.date>=start&&row.date<=end);
      const missing=rows.filter(row=>String(row.amount||'').trim()===''||String(row.turnover??row.turnover_rate_pct??'').trim()==='');
      if(missing.length)targets.push({stock,file,original,headers:parsed.headers,rows:parsed.rows,missingCount:missing.length,start:missing.map(r=>r.date).sort()[0],end:missing.map(r=>r.date).sort().at(-1),isNew:false});
    }else if(!currentHistoryPaths(stock.code,runtime).some(existsSync))targets.push({stock,file,original:null,headers:[],rows:[],missingCount:0,start,end,isNew:true});
  }
  const filtered=targets.filter(target=>!config.newOnly||target.isNew).filter(target=>!config.existingOnly||!target.isNew);
  filtered.sort((a,b)=>a.stock.code.localeCompare(b.stock.code));
  return {library,start,end,runtime,targets:config.maxCodes?filtered.slice(0,config.maxCodes):filtered};
}

function mergeRows(target,sourceRows){
  const provider=new Map(sourceRows.map(row=>[row.date,row]));
  let amountFilled=0,turnoverFilled=0,rejectedVolume=0,overlap=0;
  if(target.isNew){
    const headers=['date','code','open','close','high','low','volume','security','amount','amplitude','change_pct','change_amount','turnover','source','adjust','name','volume_unit','amount_source','turnover_source'];
    const rows=sourceRows.map(row=>({...row,code:target.stock.code,security:target.stock.code+(target.stock.code.startsWith('6')?'.XSHG':target.stock.code.startsWith('92')?'.XBSE':'.XSHE'),source:PROVIDER,adjust:'qfq',name:target.stock.name,volume_unit:'hands',amount_source:PROVIDER,turnover_source:PROVIDER}));
    return {headers,rows,amountFilled:rows.length,turnoverFilled:rows.length,rejectedVolume:0,overlap:0,created:true};
  }
  const headers=[...target.headers];
  for(const key of ['amount','turnover','amount_source','turnover_source'])if(!headers.includes(key))headers.push(key);
  const rows=target.rows.map(row=>({...row}));
  for(const row of rows){
    if(!dateKey(row.date)||row.date<target.start||row.date>target.end)continue;
    const source=provider.get(row.date);if(!source)continue;overlap++;
    let localVolume;try{localVolume=number(row.volume,'本地成交量');}catch{rejectedVolume++;continue;}
    if(Math.abs(localVolume-Number(source.volume))>1.01){rejectedVolume++;continue;}
    if(String(row.amount||'').trim()===''&&source.amount!=null){row.amount=source.amount;row.amount_source=PROVIDER;amountFilled++;}
    const turnoverField=headers.includes('turnover')?'turnover':'turnover_rate_pct';
    if(String(row.turnover??row.turnover_rate_pct??'').trim()===''&&source.turnover!=null){row[turnoverField]=source.turnover;row.turnover_source=PROVIDER;turnoverFilled++;}
  }
  return {headers,rows,amountFilled,turnoverFilled,rejectedVolume,overlap,created:false};
}

async function main(){
  const config=argsOf(process.argv.slice(2)),{library,start,end,runtime,targets}=prepareTargets(config);
  if(end<start)throw Error('日期范围倒置');
  if(targets.length>200&&config.maxCodes===0)throw Error(`当前筛选涉及${targets.length}只股票；请明确指定--max-codes分批核验，避免触发来源限流。`);
  if(config.apply&&config.maxCodes===0)throw Error('写入模式必须显式指定--max-codes，保护现有历史文件。');
  const report={schema:'mquant.a-share-daily-field-supplement.v1',mode:config.apply?'apply':'dry_run',provider:PROVIDER,adjust:'qfq',volume_unit:'hands',start,end,library_version:library.version,
    target_codes:targets.length,existing_codes:targets.filter(x=>!x.isNew).length,new_local_codes:targets.filter(x=>x.isNew).length,started_at:new Date().toISOString(),rate_limited:false,
    summary:{fetched:0,fetch_errors:0,created_files:0,amount_filled:0,turnover_filled:0,rejected_volume_rows:0,overlap_rows:0},codes:[]};
  let cursor=0,nextAllowed=0,rateLimited=false;
  const worker=async()=>{
    while(!rateLimited){const index=cursor++;if(index>=targets.length)return;const target=targets[index];
      const wait=Math.max(0,nextAllowed-Date.now());nextAllowed=Math.max(Date.now(),nextAllowed)+config.intervalMs;if(wait)await new Promise(resolve=>setTimeout(resolve,wait));
      let result;
      try{
        const daily=await fetchDaily(target.stock.code,target.start,end,config.timeoutMs);report.summary.fetched++;
        if(!daily.length)result={code:target.stock.code,name:target.stock.name,state:'no_rows',reason:'数据源没有返回此股票在请求区间内的日线'};
        else{
          const merged=mergeRows(target,daily);const changed=merged.created||merged.amountFilled>0||merged.turnoverFilled>0;
          if(config.apply&&changed){
            const content=csvText(merged.headers,merged.rows);atomic(target.file,content);
            const reread=csvRows(readFileSync(target.file,'utf8'));
            if(reread.rows.length!==merged.rows.length||reread.rows.some((row,i)=>row.date!==merged.rows[i].date))throw Error('写入后自检失败：记录数或日期顺序改变');
            if(merged.rows.some(row=>row.source===PROVIDER&&(!row.amount_source||!row.turnover_source)))throw Error('写入后自检失败：字段来源标记缺失');
            if(merged.created)report.summary.created_files++;
          }
          result={code:target.stock.code,name:target.stock.name,state:changed?'ready':'no_verified_fields',requested_rows:target.missingCount,source_rows:daily.length,overlap_rows:merged.overlap,
            amount_filled:merged.amountFilled,turnover_filled:merged.turnoverFilled,rejected_volume_rows:merged.rejectedVolume,first_date:daily[0].date,last_date:daily.at(-1).date,
            file_created:merged.created,sha256_after:config.apply&&changed?hash(readFileSync(target.file)):undefined};
          report.summary.amount_filled+=merged.amountFilled;report.summary.turnover_filled+=merged.turnoverFilled;report.summary.rejected_volume_rows+=merged.rejectedVolume;report.summary.overlap_rows+=merged.overlap;
        }
      }catch(error){if(error.rateLimited)rateLimited=true;report.summary.fetch_errors++;result={code:target.stock.code,name:target.stock.name,state:error.rateLimited?'rate_limited':'fetch_error',reason:String(error.message).slice(0,250)};}
      report.codes.push(result);
      if(report.codes.length===1||report.codes.length%50===0||report.codes.length===targets.length)console.log(JSON.stringify({stage:'progress',completed:report.codes.length,total:targets.length,last:result}));
    }
  };
  await Promise.all(Array.from({length:Math.min(config.concurrency,Math.max(1,targets.length))},worker));
  report.rate_limited=rateLimited;report.finished_at=new Date().toISOString();
  const skipped=targets.slice(report.codes.length);for(const target of skipped)report.codes.push({code:target.stock.code,name:target.stock.name,state:'not_requested',reason:'来源限流后停止新增请求'});
  mkdirSync(RUNTIME,{recursive:true});const reportPath=join(RUNTIME,config.apply?'latest-apply.json':'latest-dry-run.json');atomic(reportPath,JSON.stringify(report,null,2)+'\n');
  if(config.apply&&report.summary.amount_filled+report.summary.turnover_filled+report.summary.created_files>0){
    const manifestPath=join(RAW,`supplemental-fields-manifest-${start}-${end}.json`);
    atomic(manifestPath,JSON.stringify({schema:report.schema,provider:PROVIDER,adjust:'qfq',volume_unit:'hands',applied_at:report.finished_at,start,end,library_version:library.version,
      summary:report.summary,codes:report.codes.filter(row=>row.state==='ready')},null,2)+'\n');
  }
  console.log(JSON.stringify({report_path:reportPath,mode:report.mode,targets:report.target_codes,summary:report.summary,rate_limited:report.rate_limited},null,2));
}

main().catch(error=>{console.error(error.stack||error);process.exitCode=1;});
