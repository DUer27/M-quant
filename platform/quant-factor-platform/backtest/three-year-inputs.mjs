import {inspectPythonThreeYear} from './python-three-year-preflight.mjs';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {dailyStrategySpec,FIRST_STRATEGY_SPEC} from './spec.mjs';
import {inspectLongSnapshot} from './long-data.mjs';
import {inspectPoolSnapshot} from './pool-data.mjs';
import {poolStrategy,POOL_DEFERRED} from './pool-strategies.mjs';
import {isStrategyPoolEntry} from '../strategy-pool-policy.mjs';
import {inspectLongUniverse} from './long-universe.mjs';

export const THREE_YEAR_RANGE=Object.freeze({start:'2023-01-01',end:'2025-12-31'});

// 清单只盘点输入身份和覆盖范围；SHA、逐日字段和账户仍由本次执行核验。
export function inspectThreeYearInputs(projectRoot,strategies,{definitions=[]}={}){
  const annual=inspectLongSnapshot(projectRoot);let metadata=null,annualError=null;
  if(annual.available){let db;try{db=new DatabaseSync(annual.file,{readOnly:true});metadata=Object.fromEntries(db.prepare('SELECT key,value FROM meta').all().map(row=>[row.key,JSON.parse(row.value)]));}
    catch(error){annualError=error.message;}finally{db?.close();}}
  const rows=strategies.filter(isStrategyPoolEntry).map(strategy=>{
    const daily=dailyStrategySpec(strategy.id),pool=poolStrategy(strategy.id);
    const row={strategyId:strategy.id,name:strategy.name,requestedRange:THREE_YEAR_RANGE,ready:false,requiresRuntimeAudit:true,
      requirements:strategy.requirements||[],inputStatus:'missing',formulaSource:daily?.source||pool?.source||strategy.implementation||null};
    if(daily||strategy.kind==='python_strategy'||strategy.runtime==='mquant.python-strategy.v1'){
      Object.assign(row,{executor:daily?'long-worker.mjs':'python-worker.mjs',archiveEngine:daily?'annual':'core',inputKind:'shared_annual_database',snapshotId:annual.manifest?.snapshotId,universeId:metadata?.universe?.id||annual.manifest?.universe?.id});
      if(!annual.available||annualError)return {...row,blocker:{code:annual.code||'LONG_SNAPSHOT_INVALID',message:annualError||annual.message}};
      const years=[2023,2024,2025].every(year=>metadata.calendarYears?.[year]?.verified===true);
      const formula=daily?.id===FIRST_STRATEGY_SPEC.id?metadata.formula?.formulaSha256:daily?.sourceScriptSha256||strategy.poolEntry?.definitionSha256;
      const binding={strategyId:strategy.id,variant:daily?.variant||strategy.variant,snapshotId:row.snapshotId,universeId:row.universeId,period:THREE_YEAR_RANGE,formula};
      row.binding={...binding,sha256:createHash('sha256').update(JSON.stringify(binding)).digest('hex')};
      row.availableUniverses=[row.universeId];
      if(daily?.id==='kline_assisted_confirmation'){
        const csi300=inspectLongUniverse(projectRoot,{strategyId:strategy.id,universeId:'csi300',period:THREE_YEAR_RANGE},annual.manifest);
        if(csi300.available){row.availableUniverses=[...new Set([...row.availableUniverses,'csi300'])];row.csi300Binding=csi300.binding;}
      }
      if(!daily){
        const definition=definitions.find(d=>d.id===strategy.id)??strategy;
        const report=inspectPythonThreeYear({projectRoot,definition,universeId:row.universeId});
        row.pythonInputCheck=report;
        if(!report.passed)return {...row,blocker:report.blockers[0]};
        if(report.definitionSha256!==formula||report.snapshotId!==row.snapshotId)
          return {...row,blocker:{code:'STRATEGY_SNAPSHOT_CHANGED',message:'策略或输入身份在预检期间发生变化'}};
      }
      const formulaPresent=typeof formula==='string'&&/^[a-f0-9]{64}$/.test(formula);
      return {...row,ready:years&&formulaPresent,inputStatus:years&&formulaPresent?'coverage_only':'missing',...(!years?{blocker:{code:'ANNUAL_CALENDAR_REQUIRED',message:'年度快照缺少完整三年日历证据'}}:!formulaPresent?{blocker:{code:'STRATEGY_FORMULA_REQUIRED',message:'缺少本策略冻结公式指纹'}}:{})};
    }
    if(pool){
      Object.assign(row,{executor:'pool-worker.mjs',archiveEngine:'core',inputKind:'strategy_snapshot',universeId:pool.universe});
      if(pool.requiredEvidence){row.requiredInputEvidence=pool.requiredEvidence;row.inputContract=pool.sinaResearch?'docs/sina-flow-research-v1.md':'docs/three-year-executors-20261213.md';row.preparation=null;}
      if(pool.sinaResearch)Object.assign(row,{sinaResearch:true,researchOnly:true,parentId:pool.parentId,variant:pool.variant,
        lagTradingDays:1,publicationTimeVerified:false,boundary:pool.boundary});
      try{const {manifest}=inspectPoolSnapshot(projectRoot,strategy.id);row.snapshotId=manifest.snapshotId;row.availableRange=manifest.period;
        row.requiredFactors=Object.keys(pool.factors);row.membershipPolicy=pool.mode==='lcr_pool_dynamic'?'last_observed_historical_slice':pool.universe==='fixed_research'?'fixed_research_hindsight':'point_in_time';
        row.preparation=pool.id.includes('low_crowding_reversal')?'python tools/prepare_three_year_lcr_inputs.py':pool.requiredEvidence?null:pool.mode==='ohlcv_rank'&&pool.variant==='regime_csi300_expanding_qcut_no_future_v1'?'python tools/prepare_three_year_regime_inputs.py':'python tools/prepare_three_year_ohlcv_inputs.py';
        if(manifest.period?.start<=THREE_YEAR_RANGE.start&&manifest.period?.end>=THREE_YEAR_RANGE.end)return {...row,ready:true,inputStatus:'coverage_only'};
        row.inputStatus='partial';
        return {...row,blocker:{code:'THREE_YEAR_SNAPSHOT_REQUIRED',message:`本策略快照仅覆盖 ${manifest.period?.start||'未知'} 至 ${manifest.period?.end||'未知'}`}};
      }catch(error){return {...row,blocker:{code:error.code||'POOL_SNAPSHOT_REQUIRED',message:error.message}};}
    }
    const deferred=POOL_DEFERRED[strategy.id];
    return {...row,executor:null,archiveEngine:null,blocker:{code:deferred?.code||'STRATEGY_INPUT_OR_ADAPTER_REQUIRED',message:deferred?.reason||'尚缺本策略三年输入或完整执行适配器，不能用其他策略代跑'}};
  });
  return {schema:'mquant-three-year-inputs.v1',checkedAt:new Date().toISOString(),requestedRange:THREE_YEAR_RANGE,allReady:rows.length>0&&rows.every(row=>row.ready),ready:rows.filter(row=>row.ready).length,total:rows.length,strategies:rows,note:'ready仅表示已找到覆盖区间的输入身份；文件SHA、逐日字段、策略规则和账户仍须本次执行核验，不代表三年回测成功。'};
}
