"""按证券、历史状态和公告阶段生成当日限价，并逐条对照真实OHLC。"""
import bisect
import collections
from datetime import date,timedelta
from decimal import Decimal,ROUND_HALF_UP

from annual_completion_sources import BASE,WORK
from prepare_long_backtest import read,atomic,digest


def tick(value):
    # 累计因子源保留有限小数；先消除1e-8元以下重建噪声，避免半分价被浮点误舍。
    exact=Decimal(str(value)).quantize(Decimal('.00000001'),rounding=ROUND_HALF_UP)
    return float(exact.quantize(Decimal('.01'),rounding=ROUND_HALF_UP))


def price_limits(reference,up,down=None):
    ref=Decimal(str(reference))
    higher=Decimal(str(up))
    lower=Decimal(str(up if down is None else down))
    quantum=Decimal('.01')
    top=(ref*(1+higher)).quantize(quantum,rounding=ROUND_HALF_UP)
    bottom=(ref*(1-lower)).quantize(quantum,rounding=ROUND_HALF_UP)
    # 计算结果与前收盘相同的，按最小报价单位扩展一个价位。
    if top==ref:
        top+=quantum
    if bottom==ref:
        bottom-=quantum
    return float(top),float(max(quantum,bottom))


def delisting_phases(status,calendar):
    phases={}
    sh=read(BASE/'sh-st-events.json')
    for row in sh['records']:
        if row.get('tradingPhase')!='delisting_consolidation' or row.get('status')!='verified_transition':
            continue
        code,day=row['code'],row['effectiveDate']
        phases[code]={'announcedStart':day,'source':'pipeline/sh-st-events.json',
            'announcementId':row.get('announcementId'),'sourcePublishedDate':row.get('publishedDate')}
    for row in read(WORK/'szse-halts-export.json')['rows']:
        if '退市整理期' not in row.get('停牌原因','') or not row.get('复牌时间'):
            continue
        code=row['证券代码']
        if not code.startswith(('00','30')):
            continue
        day=row['复牌时间'][:10]
        if '2023-01-01'<=day<='2025-12-31':
            previous=phases.get(code)
            if previous and previous['announcedStart']!=day:
                raise ValueError(code+'退市整理起始日期冲突')
            phases[code]={'announcedStart':day,'source':'pipeline/completion/szse-halts-export.json','row':row}
    names=read(BASE/'szse-name-intervals.json')
    if names.get('source')!='https://www.szse.cn/api/report/ShowReport' or names.get('conflicts') or names.get('crossCheck',{}).get('conflictingRows'):
        raise ValueError('深交所历史简称来源或已观察区间存在冲突')
    for code,intervals in names['intervals'].items():
        for row in intervals:
            name=row.get('historicalName') or ''
            if not (name.endswith('退') or name.startswith('退市')):
                continue
            day=row.get('effectiveDate') or row['start']
            previous=phases.get(code)
            if previous and previous['announcedStart']!=day:
                raise ValueError(code+'交易所简称和退市整理复牌日期冲突')
            phases[code]={'announcedStart':day,'source':'pipeline/szse-name-intervals.json',
                'officialNameInterval':row,'phaseBasis':'exchange_verified_delisting_trading_name_effective_date'}
    proof=read(WORK/'sources/bse-guangdao-issuer-pdf.json')
    text_path=WORK/'sources/bse-guangdao-issuer-pdf.txt'
    if proof and text_path.exists():
        compact=''.join(text_path.read_text(encoding='utf-8').split())
        if '2025年12月11日' not in compact or '30%' not in compact:
            raise ValueError('广道退市整理原公告证据不符')
        phases['920680']={'announcedStart':'2025-12-11','source':proof['source'],'sha256':proof['sha256']}
    for code,phase in phases.items():
        rows=status.execute("SELECT date FROM status WHERE code=? AND date>=? AND trade_status='1' ORDER BY date LIMIT 1",
            (code,phase['announcedStart'])).fetchall()
        if rows:
            phase['firstTradingDate']=rows[0][0]
        elif phase['announcedStart']<=calendar[-1]:
            raise ValueError(code+'退市整理阶段没有实际首个交易日')
    return phases


def execution_limits(stock,day,is_st,listed_sessions,reference,phase=None):
    code,exchange=stock['code'],stock['exchange']
    proof={'source':'pipeline/completion/market-rule-evidence.json','version':'2023-2025.v1',
           'referenceSource':'previous_raw_close_times_historical_adjustment_ratio'}
    result={'ruleAvailableAt':day+'T09:00:00+08:00','ruleEvidence':proof}
    if phase and day>=phase['announcedStart']:
        result['tradingPhase']='delisting_consolidation'
        proof['phaseEvidence']=phase
        if day==phase.get('firstTradingDate'):
            return {**result,'limitStatus':'unlimited','limitRule':'delisting_first_session'}
        rate=Decimal('.3') if exchange=='bj' else Decimal('.2') if code.startswith(('30','688','689')) else Decimal('.1')
        label='delisting_later_sessions'
    elif ((exchange=='bj' and stock['listed_date']>='2021-11-15' and listed_sessions==1)
            or (code.startswith(('30','688','689')) and listed_sessions<=5)
            or (exchange!='bj' and not code.startswith(('30','688','689')) and stock['listed_date']>='2023-04-10' and listed_sessions<=5)):
        return {**result,'limitStatus':'unlimited','limitRule':'ipo_initial_sessions'}
    elif exchange!='bj' and not code.startswith(('30','688','689')) and listed_sessions==1 and stock['listed_date']<'2023-04-10':
        top,bottom=price_limits(reference,Decimal('.44'),Decimal('.36'))
        return {**result,'limitStatus':'limited','limitRule':'main_ipo_before_registration','limitUp':top,'limitDown':bottom}
    else:
        rate=Decimal('.3') if exchange=='bj' else Decimal('.2') if code.startswith(('30','688','689')) else Decimal('.05') if is_st=='1' else Decimal('.1')
        label='bse_30' if exchange=='bj' else 'star_chinext_20' if code.startswith(('30','688','689')) else 'main_st_5' if is_st=='1' else 'main_10'
    top,bottom=price_limits(reference,rate)
    return {**result,'limitStatus':'limited','limitRule':label,'limitUp':top,'limitDown':bottom}


def limit_violations(bar):
    if bar.get('limitStatus')=='unlimited' or bar.get('tradestatus')!='1':
        return []
    problems=[]
    for key in ('open','high','low','close'):
        value=bar[key]
        if value>bar['limitUp']+.000001 or value<bar['limitDown']-.000001:
            problems.append(key)
    return problems


def publish_evidence():
    """记录已阅读原公告的具体规则片段；全量OHLC验收另行记录，不以文件存在冒充通过。"""
    manifest=read(WORK/'rule-notice-manifest.json')
    notices={r['id']:r for r in manifest['records']}
    definitions={
        'main_registration_ipo':('main-registration',['前5个交易日','10%']),
        'chinext_ipo_and_regular':('chinext',['前5个交易日','20%','44%','36%']),
        'star_ipo_and_regular':('star',['前5个交易日','20%']),
        'bse_ipo_and_regular':('bse-ipo',['首日不设涨跌幅限制','30%'])}
    records=[]
    for key,(name,requirements) in definitions.items():
        notice=notices[name]
        pdf=WORK/notice['pdf']['binaryFile']
        content=pdf.with_suffix('.txt').read_text(encoding='utf-8')
        compact=''.join(content.split())
        if not all(t in compact for t in requirements):
            raise ValueError(name+'规则文本未包含已声明的价格限制')
        positions=[compact.index(t) for t in requirements]
        records.append({'id':key,'source':notice['pdf']['source'],'pdf':notice['pdf']['binaryFile'],
            'sha256':digest(pdf),'announcement':notice['announcement']['announcementTitle'],
            'proof':[compact[max(0,p-90):p+180] for p in positions]})
    stock_notice=read(WORK/'sources/special-notices/1213274237.json')
    text=''.join((WORK/'sources/special-notices/1213274237.txt').read_text(encoding='utf-8').split())
    phrase='股票交易日涨跌幅限制为5%'
    if phrase not in text:
        raise ValueError('主板ST5%价格限制缺少原公告确认')
    pos=text.index(phrase)
    records.append({'id':'main_st_5','source':stock_notice['source'],'sha256':stock_notice['sha256'],
        'pdf':stock_notice['binaryFile'],'proof':[text[max(0,pos-100):pos+len(phrase)+40]]})
    cdr_rule=read(WORK/'sources/cdr/sse-star-rules-2019.json')
    if cdr_rule:
        cdr_text=''.join((WORK/'sources/cdr/sse-star-rules-2019.txt').read_text(encoding='utf-8').split())
        phrase='科创板存托凭证在本所上市交易，以份为单位'
        if phrase not in cdr_text or '不小于200股' not in cdr_text:
            raise ValueError('科创板存托凭证适用规则或最小申报数量缺少明确证据')
        pos=cdr_text.index(phrase)
        unit_pos=cdr_text.index('不小于200股')
        records.append({'id':'star_cdr','source':cdr_rule['source'],'pdf':cdr_rule['binaryFile'],
            'sha256':cdr_rule['sha256'],'proof':[cdr_text[max(0,pos-10):pos+200],cdr_text[max(0,unit_pos-35):unit_pos+120]],
            'unit':'CDR份','minimum':200,'step':1,'priceLimit':'.20',
            'basis':'第十四条明确以份计价，并依照本规定及其他股票交易规则执行；第二十条规定最小申报数量。'})
    report={'schema':'annual-market-rule-evidence.v1','sourceStatus':'verified_issuer_rule_disclosures',
        'requestedRange':{'start':'2023-01-01','end':'2025-12-31'},'records':records,
        'referencePolicy':'previous raw close multiplied by factors effective on the relevant historical dates; round reconstruction noise below 1e-8 yuan, then ROUND_HALF_UP to 0.01 yuan',
        'phaseSources':['pipeline/sh-st-events.json','pipeline/szse-name-intervals.json','pipeline/completion/szse-halts-export.json','pipeline/completion/sources/bse-guangdao-issuer-pdf.json'],
        'componentSha256':digest(__file__),'fullOhlcAcceptanceRequired':True,'canRunBacktest':False}
    atomic(WORK/'market-rule-evidence.json',report)
    return report
