// 静态预检不执行策略。动态参数、逐股历史长度及真实依赖由执行层复核。
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {inspectLongSnapshot} from './long-data.mjs';
import {publishedPythonStrategy,PYTHON_CAPABILITIES,pythonError} from './python-contract.mjs';

const parser=fileURLToPath(new URL('./python-runtime/inspect_history.py',import.meta.url));
const parsed=new Map();
export const isAnnualPythonRange=p=>p?.start>='2023-01-01'&&p?.end<='2025-12-31'&&p.start<=p.end;
export const fullRange=Object.freeze({start:'2023-01-01',end:'2025-12-31'});
function parseSource(bundle){
  if(parsed.has(bundle.sourceSha256))return parsed.get(bundle.sourceSha256);
  const out=spawnSync(process.env.PYTHON||(process.platform==='win32'?'python':'python3'),
    ['-I','-B','-S',parser],{windowsHide:true,input:bundle.implementation.code,encoding:'utf8',timeout:5000,maxBuffer:2**20});
  if(out.status!==0)throw pythonError('无法读取 Python 策略语法树，请检查解析器及 Python 环境','PYTHON_ANALYSIS_UNAVAILABLE');
  const result=JSON.parse(out.stdout);
  if(parsed.size>=64)parsed.delete(parsed.keys().next().value);
  parsed.set(bundle.sourceSha256,result);
  return result;
}

export function inspectPythonThreeYear({projectRoot,definition,period=fullRange,universeId='all_a'}){
  const blockers=[],warnings=[],fields=new Set();
  const reject=(code,message)=>blockers.push({code,message});
  const details={scope:'annual_python_input',period,universeId,blockers,warnings,backtestExecuted:false,
    requiresRuntimeAudit:true,dependenciesChecked:false};
  let db;
  try{
    const bundle=publishedPythonStrategy(definition);
    const requirements=bundle.requirements||{};
    Object.assign(details,{sourceSha256:bundle.sourceSha256,definitionSha256:definition.poolEntry.definitionSha256,
      python:requirements.python,packages:requirements.packages||[],capabilities:requirements.capabilities||[]});
    for(const name of details.capabilities)if(!PYTHON_CAPABILITIES.includes(name))
      reject('CAPABILITY_UNAVAILABLE','尚未接入声明的能力 '+name);
    const ast=parseSource(bundle);
    if(ast.syntaxLine)throw pythonError('Python 源码语法错误，第 '+ast.syntaxLine+' 行','PYTHON_SYNTAX_ERROR');
    if(!ast.functions.includes('handle_data'))warnings.push('未发现顶层 handle_data 定义，加载时核验可调用入口');
    for(const name of ['before_trading_start','after_trading_end','on_order','on_trade'])
      if(ast.functions.includes(name))reject('CAPABILITY_UNAVAILABLE','日线执行层暂不支持回调 '+name);
    let lookback=0;
    for(const {name,args,line} of ast.calls){
      const at='第 '+line+' 行 ';
      if(name==='get_universe'){
        if(typeof args.universe_id==='string'&&args.universe_id!==universeId)
          reject('HISTORICAL_UNIVERSE_REQUIRED',at+'请求的股票池 '+args.universe_id+' 与本次股票池不一致');
      }else if(name==='get_history'){
        if((args.frequency!=null&&args.frequency!=='1d')||(args.adjust!=null&&args.adjust!=='none'))
          reject('CAPABILITY_UNAVAILABLE',at+'只支持原价日线，当前频率或复权方式不可用');
        if(Array.isArray(args.fields))args.fields.forEach(k=>fields.add(k));
        else warnings.push(at+'历史字段需运行时核验');
        if(Number.isInteger(args.count)){
          if(args.count<1||args.count>10000)reject('INSUFFICIENT_WARMUP',at+'历史窗口须在 1 至 10000 之间');
          if(Array.isArray(args.securities)&&args.securities.length*args.count>200000)
            reject('RESOURCE_LIMIT_EXCEEDED',at+'一次历史请求超过 200000 行');
          lookback=Math.max(lookback,args.count);
        }else warnings.push(at+'历史窗口需运行时核验');
      }else reject('CAPABILITY_UNAVAILABLE',at+'当前日线执行接口不支持 '+name);
    }
    details.historyFields=[...fields].sort();
    details.maxLookback=lookback;
    const annual=inspectLongSnapshot(projectRoot);
    if(!annual.available)throw pythonError(annual.message,annual.code||'LONG_SNAPSHOT_REQUIRED');
    details.snapshotId=annual.manifest.snapshotId;
    db=new DatabaseSync(annual.file,{readOnly:true});
    const meta=Object.fromEntries(db.prepare("SELECT key,value FROM meta WHERE key IN ('universe','calendarYears','evidence')").all().map(r=>[r.key,JSON.parse(r.value)]));
    if(meta.universe?.id!==universeId||meta.universe?.membership!=='point_in_time'||!meta.evidence?.historicalMembership?.verified)
      reject('HISTORICAL_UNIVERSE_REQUIRED','年度 Python 入口需要已核实的历史股票池，不能替换为其他股票池');
    const days=db.prepare('SELECT date FROM calendar WHERE date BETWEEN ? AND ? ORDER BY date').all(period.start,period.end);
    const first=days[0]?.date,last=days.at(-1)?.date;
    const full=period.start===fullRange.start&&period.end===fullRange.end;
    if(!days.length||days.some(r=>meta.calendarYears?.[r.date.slice(0,4)]?.verified!==true)
       ||(full&&(days.length!==727||first!=='2023-01-03'||last!=='2025-12-31'||
          [2023,2024,2025].some(y=>meta.calendarYears?.[y]?.sessions!==days.filter(d=>d.date.startsWith(String(y))).length))))
      reject('ANNUAL_CALENDAR_REQUIRED','年度日历未通过核验，完整三年须覆盖 727 个交易日');
    if(first){
      const before=db.prepare('SELECT count(*) AS n FROM calendar WHERE date<?').get(first).n;
      Object.assign(details,{first,last,tradingDays:days.length,warmupCalendarDays:before});
      if(!before||lookback>before+days.length)reject('INSUFFICIENT_WARMUP','年度库的日历长度无法满足所需历史窗口');
      else if(lookback>before+1)warnings.push('首个交易日尚不满足最长窗口，需核验策略实际取数日期');
      const hasMembers=db.prepare('SELECT 1 AS valid FROM memberships WHERE date=? LIMIT 1');
      if(days.some(r=>!hasMembers.get(r.date)))reject('HISTORICAL_UNIVERSE_REQUIRED','请求区间有交易日缺少历史成员');
      const sample=db.prepare('SELECT payload FROM bars WHERE date=? LIMIT 1').get(first);
      if(!sample)reject('FIELD_UNAVAILABLE','缺首日行情样本');
      else{
        const row=JSON.parse(sample.payload);
        for(const name of fields)if(!Object.hasOwn(row,name)){
          if(/^(?:net_(?:amount|pct)_|money_flow|roe$|roa$|eps$|turnover_ratio$|market_cap$|gross_profit_margin$|net_profit_margin$|inc_.*_year_on_year$|ocf_to_revenue$)/i.test(name))
            reject('FIELD_UNAVAILABLE','年度日线未提供所需字段 '+name);
          else warnings.push('首日样本未见 '+name+'，逐股取数时复核');
        }
      }
    }
  }catch(error){reject(error.code||'PYTHON_DATA_BLOCKED',error.message);}
  finally{db?.close();}
  return {...details,passed:!blockers.length};
}

export function assertPythonInputs(check){
  if(!check.passed)throw pythonError(check.blockers.map(r=>r.message).join('，'),check.blockers[0].code);
}
