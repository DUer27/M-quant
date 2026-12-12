import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {dailyStrategySpec} from './backtest/spec.mjs';
const engines={core:'core-backtest',short:'short-backtest',annual:'long-backtest'};
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const fail=(message,status=400)=>{throw Object.assign(Error(message),{status});};
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
function key(value){if(typeof value!=='string')fail('请选择同步数据包');const split=value.indexOf('-'),engine=value.slice(0,split),id=value.slice(split+1);if(!Object.hasOwn(engines,engine)||!UUID.test(id))fail('数据包ID无效');return value;}
function validate(input,allowed){if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(name=>!allowed.includes(name)))fail('不接受未知参数或客户端文件路径');return input;}
function paging(input){const offset=input.offset===undefined?0:Number(input.offset),limit=input.limit===undefined?30:Number(input.limit);if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>100)fail('分页参数无效');return {offset,limit};}

// All reads stay under the receiving namespace. Never consult sender jobs or original reports.
export function createReceivedDataBrowser({paperRoot,verifyPackage,getAccount,getChart}){
  const packages=path.join(paperRoot,'packages');
  function metadata(selected){
    const id=key(selected),directory=path.join(packages,id);if(!fs.existsSync(directory))fail('未找到已接收数据包',404);
    const receipt=read(path.join(directory,'receipt.json'));
    if(receipt.schema!=='paper-auto-sync-receipt.v1'||receipt.key!==id||id!==receipt.engine+'-'+receipt.runId||!Array.isArray(receipt.files)||receipt.accountId&&!UUID.test(receipt.accountId))fail('接收回执身份无效',409);
    const relative='project/outputs/'+engines[receipt.engine]+'/runs/'+receipt.runId+'/job.json',entry=receipt.files.find(file=>file.path===relative);
    const bytes=fs.readFileSync(path.join(directory,relative));if(!entry||hash(bytes)!==entry.sha256||bytes.length!==entry.bytes)fail('配置副本校验失败',409);
    const job=JSON.parse(bytes);if(job.runId!==receipt.runId||job.status!=='succeeded')fail('接收配置与来源回测身份不符',409);
    const overview={key:id,runId:receipt.runId,engine:receipt.engine,strategyId:job.strategyId,strategyName:job.strategyName||dailyStrategySpec(job.strategyId)?.name||job.strategyId,receivedAt:receipt.createdAt,period:job.config?.period||{start:job.config?.start,end:job.config?.end},snapshotId:receipt.snapshotId,accountId:receipt.accountId||null,state:receipt.accountId?'account':'reference_only',inputSource:job.dataSource==='paper-daily'?'模拟盘冻结日K':receipt.engine==='core'?'独立审计日K':'报告与配置',files:receipt.files.length,bytes:receipt.files.reduce((sum,file)=>sum+(Number(file.bytes)||0),0),verification:'open_to_verify',reason:receipt.reason||null};
    return {directory,receipt,job,overview};
  }
  function catalog(input={}){
    validate(input,['search','state','offset','limit']);const {offset,limit}=paging(input),state=input.state||'all',search=String(input.search||'').trim().toLowerCase();if(!['all','account','reference_only','damaged'].includes(state)||search.length>100)fail('筛选条件无效');
    const rows=(fs.existsSync(packages)?fs.readdirSync(packages):[]).filter(name=>{try{key(name);return true;}catch{return false;}}).map(name=>{try{return metadata(name).overview;}catch(error){return {key:name,runId:name.slice(name.indexOf('-')+1),state:'damaged',strategyName:'接收包待核查',receivedAt:'',accountId:null,verification:'failed',error:error.message};}}).sort((a,b)=>String(b.receivedAt).localeCompare(String(a.receivedAt))||a.key.localeCompare(b.key));
    const counts={packages:rows.length,accounts:rows.filter(row=>row.state==='account').length,reportOnly:rows.filter(row=>row.state==='reference_only').length,damaged:rows.filter(row=>row.state==='damaged').length};
    const filtered=rows.filter(row=>(state==='all'||row.state===state)&&(!search||[row.key,row.runId,row.strategyId,row.strategyName,row.snapshotId].some(value=>String(value||'').toLowerCase().includes(search))));
    return {schema:'paper-received-catalog.v1',counts,total:filtered.length,offset,limit,rows:filtered.slice(offset,offset+limit),isolation:'只读模拟盘接收副本；不读取发送队列或回测源目录'};
  }
  function detail(input={}){
    validate(input,['key']);const info=metadata(input.key);verifyPackage(info.overview.key);
    let account=null;if(info.receipt.accountId)try{const view=getAccount(info.receipt.accountId);account={id:view.id,status:view.status,currentDate:view.currentDate,revision:view.revision,cursor:view.cursor,totalDays:view.totalDays};}catch(error){account={id:info.receipt.accountId,status:'blocked',currentDate:null,error:error.message};}
    let manifest=null;if(info.receipt.accountId){const paper=info.job.dataSource==='paper-daily',relative=paper?'project/outputs/paper-backtest-inputs/snapshots/'+info.job.snapshotId+'/manifest.json':'project/outputs/core-backtest/latest-snapshot.json';manifest=read(path.join(info.directory,relative));}
    return {...info.overview,verification:'sha256_verified',reportSha256:info.receipt.reportSha256,initialCash:info.job.config?.account?.initialCash??info.job.config?.initialCash??null,input:manifest?{period:manifest.period,stocks:manifest.stocks,sessions:manifest.sessions}:null,account,visibleThrough:account?.currentDate||null,files:info.receipt.files.map(file=>({name:file.path.endsWith('/job.json')?'策略与回测配置':file.path.endsWith('/result.json')?'原回测报告（私有）':file.path.endsWith('/data.json')?'独立冻结行情输入':'输入清单',bytes:file.bytes,sha256:file.sha256})),boundary:'行情仅开放至关联模拟账户当前日期；完整参考报告和未来记录不通过本模块导出'};
  }
  function accountFor(selected){const info=metadata(selected);verifyPackage(info.overview.key);if(!info.receipt.accountId)fail('该包仅同步报告与配置，尚无模拟行情视图',409);const account=getAccount(info.receipt.accountId);if(!account.currentDate)fail('关联账户尚无可见模拟日期',409);return account;}
  function stocks(input={}){
    validate(input,['key','search','offset','limit']);const {offset,limit}=paging(input),search=String(input.search||'').trim().toLowerCase();if(search.length>100)fail('股票搜索过长');const account=accountFor(input.key),chart=getChart(account.id);const rows=chart.symbols.filter(row=>!search||[row.code,row.name].some(value=>String(value||'').toLowerCase().includes(search)));return {key:input.key,visibleThrough:account.currentDate,total:rows.length,offset,limit,rows:rows.slice(offset,offset+limit)};
  }
  function bars(input={}){
    validate(input,['key','code','limit']);if(typeof input.code!=='string'||!/^[0-9]{6}$/.test(input.code))fail('请选择有效股票代码');const limit=input.limit===undefined?30:Number(input.limit);if(!Number.isSafeInteger(limit)||limit<1||limit>120)fail('行情样本最多120条');const account=accountFor(input.key),chart=getChart(account.id,input.code);return {key:input.key,accountId:account.id,code:chart.code,name:chart.name,visibleThrough:account.currentDate,volumeUnit:'shares',source:chart.source,bars:chart.bars.filter(row=>row.date<=account.currentDate).slice(-limit)};
  }
  return {catalog,detail,stocks,bars};
}
