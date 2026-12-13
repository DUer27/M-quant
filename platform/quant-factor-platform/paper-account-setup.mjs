import {randomUUID} from 'node:crypto';
import {paperHash} from './paper-execution.mjs';

const codePattern=/^(00|30|60)\d{4}$/;
const identity=/^[A-Za-z0-9._:-]{1,96}$/;
const allowed=new Set(['strategy_id','signal','screen_id','mode','initial_cash','account_name','provider','targets','allocation_scale']);
const fail=message=>{throw Error(message);};

export function analyzePaperAccountSetup(body,{signal,quotes=[],now=new Date()}={}) {
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!allowed.has(key)))fail('账户分析含未知参数');
  body={...body};
  for(const key of ['allocation_scale','targets'])if(typeof body[key]==='string'&&!body[key].trim())delete body[key];
  if(!signal||signal.schema_version!=='signal.v1'||!identity.test(signal.strategy_id||'')||!identity.test(signal.signal_id||'')||typeof signal.strategy_version!=='string'||!signal.strategy_version.trim())fail('请导入含策略版本的 signal.v1 JSON');
  if(!['TARGET_PORTFOLIO','RECORD_ONLY'].includes(signal.action)||!Array.isArray(signal.portfolio)||!signal.portfolio.length||signal.portfolio.length>50)fail('策略需提供1—50只明确股票，空名单不能自动推断股票数量');
  const validateRows=rows=>{
    const seen=new Set();let total=0;
    const result=rows.map(row=>{
      if(!row||!codePattern.test(row.symbol)||seen.has(row.symbol)||row.asset_type&&row.asset_type!=='stock')fail('股票代码重复或未适配；当前支持00/30/60开头普通沪深股票');
      if(!['number','string'].includes(typeof row.target_weight)||String(row.target_weight).trim()===''||!Number.isFinite(Number(row.target_weight))||Number(row.target_weight)<0||Number(row.target_weight)>1)fail('目标权重需为0—1之间的数值');
      if(row.target_quantity!=null&&(!Number.isSafeInteger(row.target_quantity)||row.target_quantity<0||row.target_quantity%100!==0))fail('策略目标股数必须是非负100股整数倍');
      seen.add(row.symbol);total+=Number(row.target_weight);
      return {symbol:row.symbol,asset_type:'stock',target_weight:Number(row.target_weight),target_quantity:row.target_quantity??null};
    });
    if(total>1+1e-9)fail('股票目标权重合计超过100%，请手动调整');
    return {rows:result,total};
  };
  const original=validateRows(signal.portfolio);
  if(body.targets!=null&&(!Array.isArray(body.targets)||!body.targets.length||body.targets.length>50))fail('自定义股票池需包含1—50只股票');
  const edited=body.targets?validateRows(body.targets.map(row=>{
    const source=original.rows.find(item=>item.symbol===row?.symbol);
    if(!source)return row;
    const numeric=['number','string'].includes(typeof row.target_weight)&&String(row.target_weight).trim()!==''&&Number.isFinite(Number(row.target_weight));
    return {...row,target_weight:numeric&&Math.abs(Number(row.target_weight)-source.target_weight)<1e-9?source.target_weight:row.target_weight,target_quantity:row.target_quantity===undefined?source.target_quantity:row.target_quantity};
  })):original;
  const largest=Math.max(...edited.rows.map(row=>row.target_weight));
  const suggestedScale=Math.min(1,edited.total>0?.89/edited.total:1,largest>0?.19/largest:1);
  const allocationScale=body.allocation_scale??suggestedScale;
  if(typeof allocationScale!=='number'||!Number.isFinite(allocationScale)||allocationScale<=0||allocationScale>1)fail('策略资金使用比例需大于0且不超过100%');
  const mode=body.mode??'virtual',provider=body.provider??'sina',initialCash=body.initial_cash??1000000;
  if(!['virtual','external'].includes(mode)||!['sina','tencent'].includes(provider))fail('账户模式或报价来源无效');
  if(typeof initialCash!=='number'||!Number.isFinite(initialCash)||initialCash<1000||initialCash>100000000||Math.abs(initialCash*100-Math.round(initialCash*100))>1e-5)fail('初始资金需为1000元至1亿元，精确到分');
  const title=String(signal.metadata?.source_strategy_name||signal.metadata?.strategy_name||signal.strategy_id).trim().slice(0,80);
  const accountName=body.account_name===undefined||typeof body.account_name==='string'&&!body.account_name.trim()?title.slice(0,40):body.account_name;
  if(typeof accountName!=='string'||!accountName.trim()||accountName.length>40||/[\x00-\x1f]/.test(accountName))fail('账户名称需为1—40个可显示字符');
  const warnings=[];
  if(signal.action==='RECORD_ONLY')warnings.push('来源策略仅可记录；创建配置不等于获准自动交易。');
  if(signal.action==='TARGET_PORTFOLIO'&&(!Number.isFinite(Date.parse(signal.expires_at))||Date.parse(signal.expires_at)<=+now))warnings.push('来源信号已过期或没有有效期；可整理账户配置，实际执行须重新取得有效信号。');
  if(allocationScale<1)warnings.push(`账户资金使用比例为${Number((allocationScale*100).toFixed(4))}%，仅缩放本账户配置；原策略权重保持留档。`);
  if(edited.total*allocationScale>.9)warnings.push('实际目标总仓位超过现有90%风控上限，执行可能被阻断。');
  if(edited.rows.some(row=>row.target_weight*allocationScale>.2))warnings.push('部分实际目标超过20%单笔含费预算；不拆单绕过风控。');
  if(edited.rows.some(row=>row.target_quantity!=null))warnings.push('显式目标股数优先于按权重估算，资金使用比例不缩减显式股数；提交时仍检查全部风控。');
  const rows=edited.rows.map((row,index)=>{
    const quote=quotes.find(q=>q.code===row.symbol),sourceTime=quote?.source_time||quote?.sourceTime||null;
    const price=mode==='virtual'?(index+1)*10:typeof quote?.last==='number'&&Number.isFinite(quote.last)&&quote.last>0?quote.last:null;
    const effectiveWeight=row.target_weight*allocationScale,estimate=price?Math.floor(initialCash*effectiveWeight/price/100)*100:null;
    return {...row,effectiveWeight,accountCode:mode==='virtual'?'SIM'+String(index+1).padStart(3,'0'):row.symbol,referencePrice:price,referenceKind:mode==='virtual'?'synthetic':price?'reference-quote':'unavailable',sourceTime,stale:mode!=='virtual'&&(!Number.isFinite(Date.parse(sourceTime))||+now-Date.parse(sourceTime)>15000||Date.parse(sourceTime)>+now+2000),estimatedQuantity:row.target_quantity??estimate,estimatedAmount:price?(row.target_quantity??estimate)*price:null};
  });
  const belowLot=rows.filter(row=>row.target_quantity==null&&row.effectiveWeight>0&&row.estimatedQuantity===0).length;
  if(belowLot)warnings.push(`${belowLot}只股票按参考价分配不足100股，估算为0股；可调整资金、权重或股票范围后重新分析。`);
  const estimateComplete=rows.every(row=>row.estimatedAmount!==null),estimatedInvestment=estimateComplete?Math.round(rows.reduce((sum,row)=>sum+row.estimatedAmount,0)*100)/100:null,estimatedHoldingCount=estimateComplete?rows.filter(row=>row.estimatedQuantity>0).length:null;
  if(estimatedInvestment!==null&&estimatedInvestment>initialCash)warnings.push('显式股数估算金额超过初始资金，实际委托会被资金或仓位风控阻断。');
  if(mode==='virtual')warnings.push('合成样本仅对应原股票代码与数量，不运行原策略源码，也不代表原策略收益。');
  if(mode==='external'&&rows.some(row=>row.referencePrice===null||row.stale))warnings.push('部分参考报价缺失或过期，股数估算只供配置；委托时按新鲜行情重新计算。');
  const quantityCount=edited.rows.filter(row=>row.target_quantity!=null).length,equalWeights=edited.rows.every(row=>Math.abs(row.target_weight-edited.rows[0].target_weight)<1e-9);
  const kline=(signal.metadata?.source_strategy_id||signal.strategy_id)==='kline_assisted_confirmation';
  const targetType=quantityCount===edited.rows.length?'explicit_quantity':quantityCount?'mixed':equalWeights?'equal_weight':'weighted';
  const typeLabels={explicit_quantity:'显式股数目标',mixed:'权重与显式股数混合',equal_weight:'等权组合',weighted:'差异权重组合'};
  const recommendation={schema:'paper.setup-recommendation.v1',strategyName:title,strategyType:(kline?'日线K线筛选 · ':'')+typeLabels[targetType],targetType,suggestedScale,sourceStockCount:original.rows.length,configuredStockCount:edited.rows.length,
    targetWeight:edited.total*suggestedScale,cashWeight:Math.max(0,1-edited.total*suggestedScale),allocationReason:'按目标权重计算，将总仓位预算控制在89%、单股新增委托预算控制在19%以内，为现有90%/20%风控留出报价保护和费用余量。',
    targetReason:quantityCount?'保留来源中的显式股数；auto表示按权重计算。资金比例不缩减显式股数。':equalWeights?'沿用策略等权分配和保留现金，不按分数擅自改权重；auto在执行时按最新报价计算100股整手。':'沿用策略各股权重，不重新等权；auto在执行时按最新报价计算100股整手。',
    notes:['资金使用比例是对策略权重的乘数；100%表示完整使用策略目标，不一定是满仓。',...(kline?['K线指标用于筛选股票；账户预算由目标组合和现有风控推导，不推断收益或风险偏好。']:[]),...(rows.some(row=>row.referencePrice===null)?['参考价缺失时仍可生成完整股票和权重建议，具体股数等待行情。']:[]),...(quantityCount?['显式股数仍需逐笔核验资金与风险，不能保证通过委托检查。']:[])]};
  const sourceKind=body.screen_id?'market-screen':body.signal?'imported':'platform';
  const sourceHash=paperHash(signal),configuration={schema:'paper.account-setup.v1',sourceKind,sourceHash,...(body.screen_id?{screenId:body.screen_id,priceBasis:signal.metadata?.price_basis,selectionDate:signal.metadata?.selection_date}:{}),strategyId:signal.strategy_id,strategyVersion:signal.strategy_version,signalId:signal.signal_id,signalDate:signal.signal_date||null,action:signal.action,targets:edited.rows,originalTargets:original.rows,allocationScale,recommendation,signal:structuredClone(signal)};
  const modified=paperHash(edited.rows)!==paperHash(original.rows);
  if(modified)warnings.push('已手动修改目标配置；保留股票与权重作为本账户的独立执行设置，并保留原策略快照。');
  if(edited.rows.some(row=>!original.rows.some(source=>source.symbol===row.symbol)))warnings.push('存在原策略未选中的股票，此配置仅供手动模拟，不能自动接管平台策略。');
  return {schema:'paper.account-setup-preview.v1',accountName:accountName.trim(),strategyName:title,recommendation,mode,provider,initialCash,count:rows.length,codes:rows.map(row=>row.accountCode),allocationScale,suggestedScale,targetWeight:Math.min(1,edited.total*allocationScale),cashWeight:Math.max(0,1-edited.total*allocationScale),estimatedInvestment,estimatedHoldingCount,rows,warnings,modified,configuration,brokerExecutionAllowed:false};
}

export function createPaperAccountSetup({desk,signalProvider,screenProvider,quoteProvider=()=>[],now=()=>new Date()}) {
  const drafts=new Map();
  function preview(body) {
    if([body?.signal,body?.strategy_id,body?.screen_id].filter(Boolean).length!==1)fail('请选择平台策略、市场筛选结果或导入JSON其中一种来源');
    if(!body?.signal&&!body?.screen_id&&!identity.test(body?.strategy_id||''))fail('请选择平台策略或导入 signal.v1 JSON');
    if(body?.screen_id&&typeof screenProvider!=='function')fail('市场筛选服务未接入');
    const signal=body.screen_id?screenProvider(body.screen_id):body.signal||signalProvider(body.strategy_id);
    const rows=Array.isArray(body.targets)?body.targets:Array.isArray(signal?.portfolio)?signal.portfolio:[];
    const codes=rows.map(row=>row?.symbol).filter(code=>typeof code==='string'&&codePattern.test(code));
    let quotes=[],quoteProblem=null;
    if(body.mode==='external')try{quotes=quoteProvider(body.provider||'sina',codes);if(!Array.isArray(quotes))throw Error('参考报价格式无效');}catch(error){quotes=[];quoteProblem=error.message;}
    const analyzed=analyzePaperAccountSetup(body,{signal,quotes,now:now()});
    if(quoteProblem)analyzed.warnings.push('参考报价暂不可用，已按策略生成目标配置；股数待有效行情。'+quoteProblem);
    for(const [key,value]of drafts)if(value.expiresAt<=+now())drafts.delete(key);
    if(drafts.size>=50)drafts.delete(drafts.keys().next().value);
    const previewId=randomUUID(),expiresAt=+now()+15*60*1000;
    drafts.set(previewId,{analyzed,expiresAt});
    const {configuration,...view}=analyzed;
    return {...view,previewId,sourceHash:configuration.sourceHash,strategyId:configuration.strategyId,strategyVersion:configuration.strategyVersion,sourceKind:configuration.sourceKind,expiresAt:new Date(expiresAt).toISOString()};
  }
  function create(body) {
    if(!body||Object.keys(body).some(key=>!['preview_id','request_id','expected_id','expected_revision'].includes(key)))fail('创建账户含未知字段');
    const draft=drafts.get(body.preview_id);
    if(!draft||draft.expiresAt<=+now())fail('配置预览已失效，请重新分析后创建；不自动换用其他策略');
    return desk.beginFromSetup(body,draft.analyzed);
  }
  return {preview,create};
}
