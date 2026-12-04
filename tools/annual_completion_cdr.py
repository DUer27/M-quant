"""CDR独立补证：取得发行人上市和每次境内分派原公告，不把空复权表当因子1。"""
import json
import re
import sqlite3
import unicodedata
from decimal import Decimal
from datetime import date,timedelta

from annual_completion_sources import Sources,BASE,WORK
from annual_completion_issuer_pdfs import pdf_text
from prepare_long_backtest import read,atomic,digest


def collect():
    source=Sources()
    actions=read(WORK/'corporate-actions.json')['actions']['689009']
    jobs=[{'id':'listing','span':'2020-10-15~2020-10-29'}]
    for action in actions:
        start=(date.fromisoformat(action['sourcePublishedDate'])-timedelta(days=2)).isoformat()
        jobs.append({'id':action['dividOperateDate'],'span':start+'~'+action['dividOperateDate']})
    results=[]
    for job in jobs:
        params={'pageNum':'1','pageSize':'30','column':'sse','plate':'sh','tabName':'fulltext','stock':'689009,9900039199',
            'searchkey':'','category':'','seDate':job['span'],'sortName':'time','sortType':'asc','isHLtitle':'false'}
        raw=source.fetch('cdr/'+job['id']+'-index','https://www.cninfo.com.cn/new/hisAnnouncement/query',params,method='POST',form=True)
        data=raw.get('data') or {}
        if data.get('hasMore'):
            raise ValueError('CDR公告索引需要分页，不允许截断')
        records=[]
        for row in data.get('announcements') or []:
            title=row['announcementTitle']
            if row['secCode']!='689009':
                continue
            if not (('上市公告书' in title and job['id']=='listing') or ('权益分派实施' in title and job['id']!='listing')):
                continue
            raw_pdf=source.fetch('cdr/'+row['announcementId'],'https://static.cninfo.com.cn/'+row['adjunctUrl'],binary=True)
            text,path=pdf_text(WORK/raw_pdf['binaryFile'])
            records.append({'announcement':row,'pdf':raw_pdf,'textFile':str(path.relative_to(WORK)).replace('\\','/')})
        results.append({**job,'records':records})
        atomic(WORK/'cdr-notice-evidence.json',{'schema':'annual-cdr-notice-evidence.v1','records':results})
        print(json.dumps({'id':job['id'],'documents':len(records)},ensure_ascii=True),flush=True)
    raw=source.fetch('cdr/sse-trading-rules-2023','https://www.sse.com.cn/lawandrules/sselawsrules2025/repeal/rules/c/c_20250612_10824490.shtml')
    print(json.dumps({'ruleSource':raw['source'],'httpStatus':raw['httpStatus']}),flush=True)


def reconstruct():
    evidence=read(WORK/'cdr-notice-evidence.json')
    actions=read(WORK/'corporate-actions.json')['actions']['689009']
    manifest={r['id']:r for r in evidence['records']}
    if set(manifest)-{'listing'}!={r['dividOperateDate'] for r in actions}:
        raise ValueError('CDR发行人公告与完整分派事件日期不一致')
    prices=sqlite3.connect((WORK/'prices.sqlite').resolve().as_uri()+'?mode=ro',uri=True)
    rows=[]
    previous_factor=Decimal(1)
    try:
        for action in sorted(actions,key=lambda r:r['dividOperateDate']):
            day=action['dividOperateDate']
            candidates=[]
            for record in manifest[day]['records']:
                text=unicodedata.normalize('NFKC',''.join((WORK/record['textFile']).read_text(encoding='utf-8').split()))
                amounts={Decimal(v) for v in re.findall(r'前收盘(?:价格|价)[\-−]([0-9.]+)',text)}
                cash={Decimal(v) for v in re.findall(r'每份存托凭证现金红利[:：]?([0-9.]+)元',text)}
                if len(amounts)!=1 or cash!={Decimal(action['dividCashPsBeforeTax'])}:
                    raise ValueError(day+'CDR虚拟除息金额或实际每份现金权益不符')
                if '不送红股' not in text or '不进行资本公积' not in text:
                    raise ValueError('CDR不能按纯现金重建有送转的事件')
                if digest(WORK/record['pdf']['binaryFile'])!=record['pdf']['sha256']:
                    raise ValueError('CDR原公告哈希不一致')
                amount=next(iter(amounts))
                pos=text.index('前收盘价格-'+str(amount)) if '前收盘价格-'+str(amount) in text else text.index('前收盘价-'+str(amount))
                candidates.append({'referenceCashPerCdr':str(amount),'actualCashPerCdr':str(next(iter(cash))),
                    'source':record['pdf']['source'],'sha256':record['pdf']['sha256'],'pdfFile':record['pdf']['binaryFile'],
                    'proof':text[max(0,pos-60):pos+75]})
            if len(candidates)<2 or len({c['referenceCashPerCdr'] for c in candidates})!=1:
                raise ValueError('CDR需要发行人及存托人两份原公告对同一虚拟除息金额一致确认')
            raw=prices.execute('SELECT date,close FROM prices WHERE code=? AND date<? AND volume>0 ORDER BY date DESC LIMIT 1',('689009',day)).fetchone()
            if not raw:
                raise ValueError('CDR除息日前缺少真实收盘价')
            close=Decimal(str(raw[1]));deduction=Decimal(candidates[0]['referenceCashPerCdr'])
            reference=close-deduction
            if reference<=0:
                raise ValueError('CDR除息参考价无效')
            previous_factor=previous_factor*close/reference
            rows.append({'code':'sh.689009','dividOperateDate':day,'backAdjustFactor':str(previous_factor),
                'source':'issuer_and_depositary_explicit_reference_cash_reconstruction','availableAt':day+'T09:00:00+08:00',
                'derivation':{'previousObservedDate':raw[0],'previousRawClose':str(close),'referenceDeduction':str(deduction),
                    'unroundedExReference':str(reference),'formula':'new_factor=prior_factor*previous_raw_close/unrounded_ex_reference',
                    'cashUnit':'CNY_per_CDR','underlyingShareRatio':'1 underlying share to 10 CDRs','noticeCrossChecks':candidates}})
    finally:
        prices.close()
    result={'code':'689009','source':'issuer_and_depositary_primary_notices','sourceSha256':digest(WORK/'cdr-notice-evidence.json'),
        'verified':True,'rows':rows,'sourceRows':len(rows),'normalizationBase':'1 before first covered distribution; multiplicative scale only',
        'policy':'CDR空复权表不作为因子1；仅依据发行人和存托人一致的纯现金除息参考金额及历史原价重建，账户使用实际每份红利另行入账'}
    atomic(WORK/'adjustments/689009.json',result)
    atomic(WORK/'cdr-adjustment-verification.json',result)
    print(json.dumps({'status':'passed','code':'689009','events':len(rows),'source':'two_primary_notices_per_event'}),flush=True)


if __name__=='__main__':
    import argparse
    parser=argparse.ArgumentParser();parser.add_argument('--reconstruct',action='store_true');args=parser.parse_args()
    reconstruct() if args.reconstruct else collect()
