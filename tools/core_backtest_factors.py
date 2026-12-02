"""从项目原脚本抽取纯因子表达式，移除未来收益研究列后按日重建。"""
import ast
import bisect
import copy
import hashlib
import json
from pathlib import Path
from urllib.request import build_opener, ProxyHandler

import numpy as np
import pandas as pd

FACTOR_NAMES = ['volume_price_confirmation','trend_alignment','technical_composite','kline_event_score',
                'crowding_risk','volume_price_divergence_risk','trend_extension_risk']


def original_formula(base,script=None):
    url='http://127.0.0.1:5555/strategy-api/joinquant-strategy-historical-script.py?strategy=core_volume_price_trend_v1'
    if script is None:
        script=build_opener(ProxyHandler({})).open(url,timeout=20).read().decode('utf-8-sig')
    tree=ast.parse(script)
    names={'clip01','bounded_peak_score','safe_ratio','rank_pct'}
    helpers=[node for node in tree.body if isinstance(node,ast.FunctionDef) and node.name in names]
    if {node.name for node in helpers}!=names:
        raise ValueError('项目原始因子辅助函数不齐，停止重建')
    original=next(node for node in tree.body if isinstance(node,ast.FunctionDef) and node.name=='build_historical_factor_table')
    start=next(i for i,node in enumerate(original.body) if isinstance(node,ast.Assign) and isinstance(node.value,ast.Call)
               and isinstance(node.value.func,ast.Attribute) and node.value.func.attr=='copy'
               and any(isinstance(part,ast.Attribute) and part.attr=='sort_values' for part in ast.walk(node)))
    body=copy.deepcopy(original.body[start:])
    class RemoveResearchReturns(ast.NodeTransformer):
        def visit_For(self,node):
            if isinstance(node.target,ast.Name) and node.target.id=='horizon':
                return None
            return self.generic_visit(node)
        def visit_Assign(self,node):
            if any(isinstance(t,ast.Name) and t.id=='out' for t in node.targets):
                node.value=ast.parse("part[['date','code','close']].copy()",mode='eval').body
            return self.generic_visit(node)
    fn=ast.FunctionDef(name='calculate_original_factors',args=ast.arguments(posonlyargs=[],args=[ast.arg(arg='price'),ast.arg(arg='universe_by_date')],kwonlyargs=[],kw_defaults=[],defaults=[]),
                       body=body,decorator_list=[])
    fn=RemoveResearchReturns().visit(fn)
    module=ast.fix_missing_locations(ast.Module(body=helpers+[fn],type_ignores=[]))
    normalized=ast.unparse(module)
    if 'future_return' in normalized or 'shift(-' in normalized or 'get_price(' in normalized:
        raise ValueError('因子表达式仍含未来收益或外部行情访问，停止编译')
    namespace={'pd':pd,'np':np,'MIN_CROSS_SECTION':80}
    exec(compile(module,'project_original_factor_formula','exec'),namespace)
    digest=hashlib.sha256(normalized.encode()).hexdigest()
    weights=next(ast.literal_eval(node.value) for node in tree.body if isinstance(node,ast.Assign) and any(isinstance(t,ast.Name) and t.id=='FACTOR_WEIGHTS' for t in node.targets))
    base.mkdir(parents=True,exist_ok=True)
    (base/'original-script.py').write_text(script,encoding='utf-8')
    (base/'factor-formula.py').write_text(normalized,encoding='utf-8')
    return namespace['calculate_original_factors'],{'formulaSha256':digest,'sourceScriptSha256':hashlib.sha256(script.encode()).hexdigest(),
        'source':'server.mjs:buildJoinQuantStrategyHistoricalScript','factorWeights':weights,'transform':'仅抽取因子计算，删除未来收益研究列；门槛与权重由现有核心策略适配器执行'}


def factor_schedule(stocks,memberships,dates,sessions,base,progress=lambda *_:None,source_script=None):
    compute,version=original_formula(base,source_script)
    prepared={}
    for code,stock in stocks.items():
        events=stock['adjustments']
        events=sorted(events,key=lambda r:r['dividOperateDate'])
        event_dates=[r['dividOperateDate'] for r in events]
        bars=[]
        for raw in stock['bars']:
            if not raw.get('date') or raw['date']>sessions[-1]:
                raise ValueError(code+'行情日期无效或超出目标')
            if raw.get('adjustflag')!='3' or raw.get('code')!=stock['security']:
                raise ValueError(code+'行情证券或不复权口径不符')
            row={}
            for key in ['open','high','low','close','volume','amount','preclose']:
                value=raw[key]
                # BaoStock明确标记的停牌日不产生交易量/金额。
                # 原始空字段保留；仅因子输入将此无成交状态解释为0。
                # 交易日或未知状态的缺失字段仍阻断，不通用补零。
                if key in ['volume','amount'] and value=='' and raw.get('tradestatus')=='0':
                    row[key]=0.0
                else:
                    row[key]=float(value)
            if not all(np.isfinite(value) for value in row.values()) or min(row[k] for k in ['open','high','low','close','preclose'])<=0 or row['volume']<0 or row['amount']<0:
                raise ValueError(code+'行情字段无效')
            if raw.get('tradestatus') not in ['0','1'] or raw.get('isST') not in ['0','1']:
                raise ValueError(code+'缺少逐日交易状态')
            ix=bisect.bisect_right(event_dates,raw['date'])-1
            factor=float(events[ix]['backAdjustFactor']) if ix>=0 else 1.0
            if not np.isfinite(factor) or factor<=0:
                raise ValueError(code+'复权因子无效')
            bars.append({**row,'date':raw['date'],'code':code,'factor':factor,'tradestatus':raw['tradestatus'],'isST':raw['isST']})
        if len({r['date'] for r in bars})!=len(bars):
            raise ValueError(code+'行情日期重复')
        expected={d for d in dates if stock['ipoDate']<=d and (not stock.get('outDate') or d<stock['outDate'])}
        if {r['date'] for r in bars}!=expected:
            raise ValueError(code+'预热或运行交易日缺失，不能以跳行滚动均线替代')
        prepared[code]=bars
    snapshots={}
    for day in sessions:
        source=memberships[day]
        if any(date>day for date in source['versionDates']):
            raise ValueError(day+'成分包含未来版本')
        members=sorted(r['code'].split('.')[1] for r in source['members'])
        valid,excluded,parts=[],[],[]
        for code in members:
            stock=stocks[code]
            history=[r for r in prepared[code] if r['date']<=day]
            if not history or history[-1]['date']!=day:
                raise ValueError(code+' '+day+'缺少行情，不能从股票池中静默删除')
            today=history[-1]
            listed_days=sum(stock['ipoDate']<=d<=day for d in dates)
            if today['isST']=='1' or listed_days<60:
                excluded.append({'code':code,'reason':'当时ST状态' if today['isST']=='1' else '上市不足60交易日'})
                continue
            if len(history)<126:
                raise ValueError(code+'预热不足126条，无法验证原公式ma250及其方向')
            # 后复权因子只取当日及以前的事件；归一化至决策日原价，
            # 并反向调整成交量。未来公司行动不进入本日数据。
            anchor=today['factor']
            records=[]
            for r in history:
                ratio=r['factor']/anchor
                records.append({'date':pd.Timestamp(r['date']),'code':code,'open':r['open']*ratio,'high':r['high']*ratio,
                                'low':r['low']*ratio,'close':r['close']*ratio,'volume':r['volume']/ratio,'money':r['amount']})
            parts.extend(records)
            valid.append(code)
        price=pd.DataFrame(parts)
        # 已验收的原始字段必须齐备；零振幅蜡烛的0/0分支沿用
        # 原公式定义，不把缺失行情或缺失因子替换为中性值。
        if price.isna().any().any():
            raise ValueError(day+'原始量价字段缺失')
        factors=compute(price,{pd.Timestamp(day):set(valid)})
        if len(factors)!=len(valid) or not np.isfinite(factors[FACTOR_NAMES].to_numpy()).all():
            raise ValueError(day+'原公式未为每个合格历史成员生成完整有限因子')
        snapshots[day]={'codes':valid,'excluded':excluded,'sourceMembershipCount':len(members),'membershipVersionDates':source['versionDates'],
            'rows':[{'code':row['code'],'values':{key:float(row[key]) for key in FACTOR_NAMES}} for row in factors.to_dict(orient='records')]}
        progress(day,len(valid))
    version['nontradingVolumePolicy']='仅来源tradestatus=0且量额字段为空时，因子输入按无成交0解释；原始空值保留，交易日缺失阻断'
    return snapshots,version
