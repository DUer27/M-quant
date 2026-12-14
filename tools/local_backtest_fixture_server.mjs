// 第4—6项本机隔离验收服务器：只接受显式指定的临时数据根，不读取本机真实底库。
import {createServer} from 'node:http';
import {readFileSync,existsSync,statSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {Worker} from 'node:worker_threads';
import {createStrategyBacktestService} from '../platform/quant-factor-platform/backtest/service.mjs';
import {inspectPoolSnapshot} from '../platform/quant-factor-platform/backtest/pool-data.mjs';

const project=resolve(fileURLToPath(new URL('..',import.meta.url))),platform=join(project,'platform/quant-factor-platform'),root=resolve(process.argv[2]||'.');
if(!root.startsWith(resolve(tmpdir())+sep)||!root.split(sep).at(-1).startsWith('mquant-local-456-'))throw Error('隔离服务只允许mquant-local-456临时目录');
const json=(res,value,status=200)=>res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}).end(JSON.stringify(value));
let hold=true;const waiting=new Set();
const gate=`const {parentPort,workerData}=require('node:worker_threads');(async()=>{await new Promise(resolve=>parentPort.once('message',resolve));await import(workerData.moduleUrl);})().catch(error=>{throw error;});`;
function createGatedWorker(module,data){
  const worker=new Worker(gate,{eval:true,execArgv:[],workerData:{...data,moduleUrl:new URL('../platform/quant-factor-platform/backtest/'+module,import.meta.url).href}});
  worker.once('exit',()=>waiting.delete(worker));
  if(hold)waiting.add(worker);else worker.postMessage('release-synthetic-only');return worker;
}
const handler=createStrategyBacktestService({projectRoot:root,getDefinitions:()=>[],getLiveStrategies:()=>[],workerFactories:{
  annual:job=>createGatedWorker('long-worker.mjs',{projectRoot:root,...job}),
  core:job=>{const saved=JSON.parse(readFileSync(join(root,'outputs/core-backtest/runs',job.id,'job.json'),'utf8')),snapshot=inspectPoolSnapshot(root,job.config.strategy.id);
    return createGatedWorker('pool-worker.mjs',{...saved,snapshotFile:snapshot.file});},
},sendJson:json,readJsonBody:async req=>{let body='';for await(const part of req)body+=part;return JSON.parse(body||'{}');}});
const markup=readFileSync(join(platform,'index.html'),'utf8'),section=markup.indexOf('<div id="data-backtest-view"'),fragment=markup.slice(markup.indexOf('>',section)+1,markup.indexOf('        <div id="position-stress-view"'));
const html=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/assets/styles.css"><link rel="stylesheet" href="/assets/data-backtest.css"></head><body><main><div id="data-backtest-view" class="view db-page active">${fragment}</div></main><script type="module" src="/assets/data-backtest.js"></script></body></html>`;
const server=createServer(async(req,res)=>{
  try{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/__test__/release'&&req.method==='POST'){hold=false;for(const worker of waiting)worker.postMessage('release-synthetic-only');waiting.clear();return json(res,{released:true});}
    if(url.pathname==='/__test__/hold'&&req.method==='POST'){hold=true;return json(res,{holding:true});}
    if(url.pathname.startsWith('/strategy-backtest-api/'))return await handler(req,res,url.pathname);
    if(url.pathname==='/')return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(html);
    const file=resolve(platform,'.'+url.pathname);
    if(!file.startsWith(platform+sep)||!existsSync(file)||!statSync(file).isFile())return json(res,{error:'not found'},404);
    res.writeHead(200,{'Content-Type':file.endsWith('.css')?'text/css':file.endsWith('.js')?'text/javascript':'application/octet-stream'}).end(readFileSync(file));
  }catch(error){json(res,{error:error.message},500);}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
console.log(JSON.stringify({event:'ready',base:'http://127.0.0.1:'+server.address().port,pid:process.pid,scope:'synthetic_fixture_only'}));
