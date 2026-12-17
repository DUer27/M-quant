/** 在 M-quant 项目根目录运行。默认检查，不会提交任何回测或交易。 */
import {readFileSync,existsSync,statSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';

const sha=text=>createHash('sha256').update(text).digest('hex');
const source=name=>readFileSync(new URL(name,import.meta.url),'utf8').replaceAll('\r\n','\n');
const analysisId='analysis_docx_daily_20261215_v1';
const strategies=[
  {
    id:'macd_momentum_daily_20261215',name:'MACD 动量 · 全A日线版',file:'macd_daily.py',
    doc:'新建 DOCX 文档 (3).docx',digest:'50f6dff29fdc2c61c9be062d3f03d06b09d2c11404cfbf28e532be91f167682e',
    fields:['close','preclose','tradestatus','isST','listedSessions'],lookback:37,
    rule:'MACD(12,26,9) 金叉且 DIF>0、当日涨幅至少 1%，按 round(DIF×100,1) 降序选前 50。每只目标 2%，未满留现金。跌出名单提交清仓。',
  },
  {
    id:'daban_v2_daily_20261215',name:'打板 v2 · 日线降级研究版',file:'daban_daily.py',
    doc:'新建 DOCX 文档 (2).docx',digest:'a7d89fe131c86c67405c83db768d1f3365c3e3fbcc442e646b11f6ccd3e5f3b0',
    fields:['close','preclose','volume','limitUp','tradestatus','isST'],lookback:6,
    rule:'仅用静态降级分支，收盘低于涨停且相差至多 0.01 元，涨幅达到板块幅度的 80%，量比至少 0.5，按涨幅降序。量比取当日量与此前 5 个有成交日均量之比。最多 5 仓，各目标 20%，不加仓。收盘按成交均价亏损 5% 或较持仓最高收盘价回落 7% 退出。无盘中盘口、排队或实时成交模拟。',
  },
];

export function bundles(){
  return strategies.map(({id,name,file,doc,digest,fields,lookback,rule})=>{
    const code=source(file);
    const python=process.env.PYTHON||(process.platform==='win32'?'python':'python3');
    const result=spawnSync(python,['-I','-B','-S','-c',
      'import ast,json,sys\ns=sys.stdin.buffer.read().decode("utf-8")\nt=ast.parse(s)\ncompile(t,"strategy.py","exec")\nassert any(isinstance(n,ast.FunctionDef) and n.name=="handle_data" and len(n.args.args)==2 for n in t.body)\nprint(json.dumps(sorted({x.name for n in ast.walk(t) if isinstance(n,ast.ImportFrom) and n.module=="mquant_api" for x in n.names if x.name!="StrategyAPIError"})))'],
      {input:code,encoding:'utf8',windowsHide:true,timeout:15000});
    assert.equal(result.status,0,result.stderr||'请先检查 Python 解释器');
    const capabilities=['initialize','handle_data',...JSON.parse(result.stdout)];
    return {id,kind:'python_strategy',name,version:'1.0.0',contractVersion:'mquant.python-strategy.v1',
      implementation:{language:'python',fileName:file,code},
      requirements:{python:'>=3.10',packages:[],capabilities},
      dataRequirements:[{dataset:'historical_all_a',frequency:'1d',adjust:'none',lookback,fields}],
      metadata:{sourceDocument:doc,documentSha256:digest,sourceSummary:rule,description:rule,
        universe:'all_a',timing:'日线收盘生成委托，下一交易日开盘尝试撮合，受涨跌停、停牌、现金及交易单位限制',
        variant:'用户确认的独立日线研究版本，与原始扫描器分开记录'}};
  });
}

export async function publishDaily({projectRoot=process.cwd(),moduleRoot=projectRoot,write=false,requireExisting=true}={}){
  const at=root=>join(root,'platform/quant-factor-platform');
  const platformRoot=at(projectRoot);
  const dbPath=join(platformRoot,'data/quant-engineer/quant-engineer.sqlite');
  if(requireExisting)assert.ok(existsSync(dbPath)&&statSync(dbPath).isFile(),'当前目录没有已初始化的量化工程师库，请在正确的 M-quant 项目下执行');
  const load=path=>import(pathToFileURL(join(at(moduleRoot),path)).href);
  const {createQuantEngineerDb}=await load('quant-engineer-db.mjs');
  const {pythonBundle,publishedPythonStrategy,PYTHON_CAPABILITIES}=await load('backtest/python-contract.mjs');
  const {buildCompletedStrategyProducts}=await load('quant-engineer-product.mjs');
  const {inspectLongSnapshot}=await load('backtest/long-data.mjs');
  const {TARGET_VALUE_BATCH_LIMIT}=await load('backtest/python-engine.mjs');
  assert(TARGET_VALUE_BATCH_LIMIT>=50,'当前 Python 执行层不支持分组委托，请先按说明安装兼容更新，尚未写入');
  const products=bundles();
  const prepared=buildCompletedStrategyProducts({strategy_products:products});
  assert.equal(prepared.accepted.length,2,JSON.stringify(prepared.issues));
  for(const product of products){
    const b=pythonBundle(product);
    assert(b.requirements.capabilities.every(name=>PYTHON_CAPABILITIES.includes(name)),product.name+' 有未支持接口');
  }
  const annual=inspectLongSnapshot(projectRoot);
  if(!annual.available)throw Error('年度库尚未就绪，'+annual.message);
  const snapshot=new DatabaseSync(annual.file,{readOnly:true});
  try{
    const meta=Object.fromEntries(snapshot.prepare("SELECT key,value FROM meta WHERE key IN ('universe','calendarYears','evidence')").all().map(r=>[r.key,JSON.parse(r.value)]));
    assert(meta.universe?.id==='all_a'&&meta.universe?.membership==='point_in_time'&&meta.evidence?.historicalMembership?.verified,'年度库缺少已核对的历史全 A 成分');
    const days=snapshot.prepare("SELECT date FROM calendar WHERE date BETWEEN '2023-01-01' AND '2025-12-31' ORDER BY date").all();
    assert(days.length===727&&days[0].date==='2023-01-03'&&days.at(-1).date==='2025-12-31','年度交易日历未通过核验');
    for(const year of [2023,2024,2025]){
      const y=meta.calendarYears?.[year];
      assert(y?.verified&&y.sessions===days.filter(r=>r.date.startsWith(String(year))).length,'年度日历与元数据不符 '+year);
    }
    assert(snapshot.prepare('SELECT COUNT(*) AS n FROM calendar WHERE date<?').get(days[0].date).n>=126,'预热日历不足');
  }finally{snapshot.close();}
  const result={annualSnapshot:annual.manifest.snapshotId,mode:write?'publish':'check',backtestSubmitted:false,strategies:[]};
  if(!write){
    result.strategies=products.map(p=>({name:p.name,productKey:p.id,sourceSha256:sha(p.implementation.code)}));
    return result;
  }
  const db=createQuantEngineerDb({platformRoot});
  try{
    let analysis=db.getAnalysis(analysisId);
    const prior=db.listStrategyProducts();
    for(const p of products){
      const conflict=prior.find(x=>x.analysisId!==analysisId&&(x.productKey===p.id||x.name===p.name));
      assert(!conflict,'已有其他同名或同编号策略，已停止，未覆盖 '+p.name);
    }
    if(!analysis)analysis=db.saveAnalysis({
      id:analysisId,title:'用户确认的日线研究策略 · MACD 动量与打板 v2',
      options:{goal:'历史全 A 股日线回测',market:'A 股',horizon:'日频'},
      result:{contract_version:'quant-engineer.blueprint.v3',meta:{source:'user_docx_daily_adaptation',documents:strategies.map(s=>({name:s.doc,sha256:s.digest}))},
        factors:[],strategies:[],strategy_products:products,validation:[]}
    });
    assert.deepEqual(analysis.productIssues,[]);
    assert.equal(analysis.strategyProducts.length,products.length);
    const entries=products.map(p=>{
      const item=analysis.strategyProducts.find(x=>x.productKey===p.id);
      assert(item&&item.executionReadiness.configReady,'策略未通过执行入口检查 '+p.name);
      assert.deepEqual(item.definition,pythonBundle(p),'已保存的策略内容有差异，禁止直接重写 '+p.name);
      return item;
    });
    for(const item of entries){
      const {created,strategy}=db.publishStrategyProduct(item.id);
      const saved=db.listPoolStrategies().find(s=>s.id===strategy.id);
      const verified=publishedPythonStrategy(saved);
      assert.equal(verified.sourceSha256,item.definition.sourceSha256);
      result.strategies.push({id:strategy.id,productKey:item.productKey,name:strategy.name,created,
        sourceSha256:verified.sourceSha256,definitionSha256:saved.poolEntry.definitionSha256});
    }
    return result;
  }finally{db.close();}
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const {values}=parseArgs({options:{publish:{type:'boolean'}}});
  console.log(JSON.stringify(await publishDaily({write:!!values.publish}),null,2));
}
