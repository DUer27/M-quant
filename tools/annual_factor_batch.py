"""原公式批量执行器：保持因子表达式，使用日期索引减少全表重复扫描。"""
import ast,hashlib,json,bisect
from pathlib import Path
import numpy as np
import pandas as pd
from core_backtest_factors import original_formula,FACTOR_NAMES


def _restore_boundary_rows(part,histories,day,stats):
    boundary=pd.Series(False,index=part.index)
    for window in [5,10,13,20,30,60,120,250]:
        mean=part['ma%d'%window]
        eps=(mean.abs()+1)*1e-12
        boundary|=part['ma%d_dir'%window].abs()<=eps
        boundary|=(part['close']-mean).abs()<=eps
    for short,long in [(5,20),(20,60),(60,120),(120,250)]:
        boundary|=(part['ma%d'%short]-part['ma%d'%long]).abs()<=(part['ma%d'%long].abs()+1)*1e-12
    for window in [5,10]:
        boundary|=part['mavol%d_dir'%window].abs()<=(part['mavol%d'%window].abs()+1)*1e-12
    for threshold in [.8,1,1.5,3,3.2,3.5,4]:
        boundary|=(part['volume_ratio']-threshold).abs()<=1e-12
    for index in part.index[boundary]:
        row=part.loc[index];history=histories[row['code']]
        history=history[history['date']<=day]
        ratio=history['adjustment_factor'].to_numpy()/float(row['adjustment_factor'])
        closes=pd.Series(history['raw_close'].to_numpy()*ratio)
        volumes=pd.Series(history['raw_volume'].to_numpy()/ratio)
        for window in [5,10,13,20,30,60,120,250]:
            means=closes.rolling(window,min_periods=max(5,window//2)).mean()
            part.at[index,'ma%d'%window]=means.iloc[-1]
            part.at[index,'ma%d_dir'%window]=means.iloc[-1]-means.iloc[-2]
        volume20=volumes.rolling(20,min_periods=10).mean().iloc[-1]
        part.at[index,'volume_ma20']=volume20
        part.at[index,'volume_ratio']=float(row['volume'])/volume20 if volume20 else np.nan
        for window in [5,10]:
            means=volumes.rolling(window,min_periods=max(3,window//2)).mean()
            part.at[index,'mavol%d'%window]=means.iloc[-1]
            part.at[index,'mavol%d_dir'%window]=means.iloc[-1]-means.iloc[-2]
        stats['recomputedRows']+=1
    return part

def batch_formula(base,source_script):
    _,version=original_formula(base,source_script)
    text=(base/'factor-formula.py').read_text(encoding='utf-8')
    tree=ast.parse(text)
    function=next(n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name=='calculate_original_factors')
    loop_index=next(i for i,n in enumerate(function.body) if isinstance(n,ast.For) and isinstance(n.target,ast.Tuple)
      and any(isinstance(x,ast.Name) and x.id=='day' for x in n.target.elts))
    function.body.insert(loop_index,ast.parse("_date_positions=price.groupby('date',sort=False).indices").body[0])
    function.body.insert(loop_index+1,ast.parse("_raw_by_code={_code:_group[['date','raw_close','raw_volume','adjustment_factor']].reset_index(drop=True) for _code,_group in price.groupby('code',sort=False)}").body[0])
    class DateLookup(ast.NodeTransformer):
        def visit_Assign(self,node):
            if any(isinstance(t,ast.Name) and t.id=='part' for t in node.targets):
                replacement=ast.parse("""part=price.iloc[_date_positions[day]].loc[lambda frame:frame['code'].isin(universe)].copy()
_anchor=part['adjustment_factor']
for _field in ['open','high','low','close','volume']:
    part[_field]=part['raw_'+_field]
part['prev_close']=part['raw_previous_close']*(part['previous_factor']/_anchor)
part['change_pct']=(part['close']/part['prev_close']-1)*100
part['amplitude']=(part['high']-part['low'])/part['prev_close']*100
for _window in [5,10,13,20,30,60,120,250]:
    part['ma%d'%_window]=part['ma%d'%_window]/_anchor
    part['ma%d_dir'%_window]=part['ma%d_dir'%_window]/_anchor
part['volume_ma20']=part['volume_ma20']*_anchor
part['volume_ratio']=part['volume']/part['volume_ma20'].replace(0,np.nan)
for _window in [5,10]:
    part['mavol%d'%_window]=part['mavol%d'%_window]*_anchor
    part['mavol%d_dir'%_window]=part['mavol%d_dir'%_window]*_anchor
part=_restore_boundary_rows(part,_raw_by_code,day,_batch_stats)
""").body
                return replacement
            return self.generic_visit(node)
    tree=ast.fix_missing_locations(DateLookup().visit(tree))
    optimized=ast.unparse(tree);namespace={'pd':pd,'np':np,'MIN_CROSS_SECTION':80,'_restore_boundary_rows':_restore_boundary_rows,'_batch_stats':{'recomputedRows':0}}
    exec(compile(tree,'original_factor_date_index_batch','exec'),namespace)
    version['batchExecutionSha256']=hashlib.sha256(optimized.encode()).hexdigest()
    version['numericBoundaryPolicy']='接近比较边界的证券逐日按原归一化顺序重算，禁止由缩放舍入改变K线和均线信号'
    version['batchMethod']='因子表达式不变；按日期索引选择截面，输入使用历史生效因子的后复权单位'
    (base/'factor-batch-formula.py').write_text(optimized,encoding='utf-8')
    return namespace['calculate_original_factors'],version

def adjusted_price_frame(stocks,last_day):
    chunks=[]
    for code,stock in stocks.items():
        events=sorted(stock.get('adjustments',[]),key=lambda r:r['dividOperateDate'])
        event_dates=[r['dividOperateDate'] for r in events]
        rows=[];previous_close=float('nan');previous_factor=1.
        for raw in stock['bars']:
            if raw['date']>last_day:continue
            index=bisect.bisect_right(event_dates,raw['date'])-1
            factor=float(events[index]['backAdjustFactor']) if index>=0 else 1.
            values={}
            for key in ['open','high','low','close','volume','amount']:
                value=raw.get(key)
                if key in ['volume','amount'] and value=='' and raw.get('tradestatus')=='0':value=0.
                values[key]=float(value)
            if not all(np.isfinite(v) for v in values.values()):raise ValueError(code+'非有限量价字段')
            rows.append({'date':raw['date'],'code':code,'open':values['open']*factor,'high':values['high']*factor,
              'low':values['low']*factor,'close':values['close']*factor,'volume':values['volume']/factor,'money':values['amount'],**{'raw_'+k:values[k] for k in ['open','high','low','close','volume']},'adjustment_factor':factor,'raw_previous_close':previous_close,'previous_factor':previous_factor})
            previous_close=values['close'];previous_factor=factor
        chunks.append(pd.DataFrame(rows))
    price=pd.concat(chunks,ignore_index=True);price['date']=pd.to_datetime(price['date'])
    return price

def validate_against_existing(project_root,base):
    from core_backtest_factors import factor_schedule
    manifest=json.loads((project_root/'outputs/core-backtest/latest-snapshot.json').read_text(encoding='utf-8'))
    data=json.loads((project_root/'outputs/core-backtest/snapshots'/manifest['snapshotId']/'data.json').read_text(encoding='utf-8'))
    script=(project_root/'outputs/core-backtest/preparation/formula/original-script.py').read_text(encoding='utf-8')
    days=['2026-11-02','2026-11-13','2026-11-27']
    expected,_=factor_schedule(data['stocks'],data['memberships'],data['calendar'],days,base/'reference',source_script=script)
    compute,version=batch_formula(base/'batch',script)
    members={pd.Timestamp(day):set(expected[day]['codes']) for day in days}
    actual=compute(adjusted_price_frame(data['stocks'],days[-1]),members)
    maximum=0.;changed=0;samples=[]
    for day in days:
        a=actual[actual.date==pd.Timestamp(day)].set_index('code')
        for row in expected[day]['rows']:
            for factor in FACTOR_NAMES:
                difference=abs(float(a.loc[row['code'],factor])-row['values'][factor])
                maximum=max(maximum,difference)
                if difference>1e-8:
                    changed+=1
                    if len(samples)<15:samples.append({'date':day,'code':row['code'],'factor':factor,'difference':difference})
    result={'maximumDifference':maximum,'changedValuesAbove1e8':changed,'samples':samples,'version':version}
    (base/'comparison.json').write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf-8')
    return result

if __name__=='__main__':
    import argparse
    p=argparse.ArgumentParser();p.add_argument('--validate',action='store_true');a=p.parse_args()
    if a.validate:
        root=Path(__file__).resolve().parents[1];base=root/'outputs/long-backtest/pipeline/factor-validation';base.mkdir(parents=True,exist_ok=True)
        result=validate_against_existing(root,base);print(json.dumps(result,ensure_ascii=True))
