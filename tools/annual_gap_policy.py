"""用户授权的邻近真实观测均值补齐；仅作用于数值层，不生成交易状态。"""
from bisect import bisect_left
from copy import deepcopy
from decimal import Decimal,ROUND_HALF_UP
from math import isfinite

NUMERIC_FIELDS=('open','high','low','close','volume','amount')
FORBIDDEN_FIELDS=('tradestatus','isST','ipoDate','outDate','code','security','adjustmentFactor','dividend','priceLimitRule')
METHOD='previous_next_real_observation_arithmetic_mean'

def _valid(value):
    if value is None or value=='':return False
    try:return isfinite(float(value))
    except (ValueError,TypeError):return False

def fill_numeric_gaps(code,rows,expected_dates,*,alternate_sources_exhausted=False,corporate_event_dates=(),fields=NUMERIC_FIELDS):
    if not alternate_sources_exhausted:
        raise ValueError('必须先完成备用来源尝试，才能使用前后均值补齐')
    if set(fields)-set(NUMERIC_FIELDS):raise ValueError('仅允许数值量价字段，禁止补造状态、身份和公司行动')
    if list(expected_dates)!=sorted(set(expected_dates)):raise ValueError('目标交易日期必须唯一且升序')
    actual={}
    for row in rows:
        day=row.get('date')
        if not day or day in actual:raise ValueError('原始观测日期缺失或重复')
        actual[day]=deepcopy(row)
    output=deepcopy(actual);audit=[];unresolved=[]
    anchors={}
    for field in fields:
        candidates=sorted((day,float(row[field])) for day,row in actual.items() if _valid(row.get(field)) and not row.get('imputed'))
        anchors[field]=([x[0] for x in candidates],[x[1] for x in candidates])
    events=sorted(set(corporate_event_dates))
    for day in expected_dates:
        row=output.setdefault(day,{'date':day,'code':code,'source':'neighbor_mean_estimate','tradestatus':None,'isST':None})
        original=actual.get(day,{})
        for field in fields:
            if _valid(original.get(field)):continue
            dates,values=anchors[field];index=bisect_left(dates,day)
            if index==0 or index==len(dates):
                unresolved.append({'code':code,'date':day,'field':field,'reason':'缺少前后两侧真实观测，禁止外推'})
                continue
            left,right=dates[index-1],dates[index]
            if any(left<event<=right for event in events):
                unresolved.append({'code':code,'date':day,'field':field,'reason':'前后观测跨公司行动，价格/股数口径不可直接平均'})
                continue
            value=(Decimal(str(values[index-1]))+Decimal(str(values[index])))/2
            quantum=Decimal('1') if field=='volume' else Decimal('.01')
            value=float(value.quantize(quantum,rounding=ROUND_HALF_UP))
            row[field]=value;row['imputed']=True;row['usesFutureData']=True;row['allowTradingOnEstimate']=False
            row['dataAvailableAt']=max(row.get('dataAvailableAt',''),right+'T18:30:00+08:00')
            audit.append({'code':code,'date':day,'field':field,'value':value,'method':METHOD,'leftDate':left,'rightDate':right,
                'leftValue':values[index-1],'rightValue':values[index],
                'availableAt':right+'T18:30:00+08:00','usesFutureData':True,'originalMissing':True})
    result=[output[d] for d in expected_dates]
    return {'rows':result,'audit':audit,'unresolved':unresolved,
        'classification':'exploratory_with_future_interpolation' if audit else 'observed_or_unresolved',
        'strictHistoricalPerformanceEligible':not audit and not unresolved}
