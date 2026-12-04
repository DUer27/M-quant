"""从巨潮发行人原公告补齐送转上市日期，保留索引、PDF、全文和解析证据。"""
import argparse
import collections
import json
import re
import subprocess
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal

import requests

from annual_completion_sources import Sources, BASE, WORK
from annual_completion_listing_notices import listing_dates, dates, PARSER_VERSION
from prepare_long_backtest import atomic, read

PDF_PYTHON=Path('C:/Users/20298/.cache/codex-runtimes/codex-primary-runtime/dependencies/python/python.exe')
ECONOMIC_PARSER_VERSION=2


def pdf_text(path):
    target=path.with_suffix('.txt')
    if not target.exists():
        subprocess.run([str(PDF_PYTHON),'-B','-c',
            'import sys,pathlib;from pypdf import PdfReader;pathlib.Path(sys.argv[2]).write_text("\\n\\n".join(p.extract_text() or "" for p in PdfReader(sys.argv[1]).pages),encoding="utf-8")',
            str(path),str(target)],check=True,timeout=60,capture_output=True)
    return target.read_text(encoding='utf-8'),target


def economic_cash_evidence(content,expected):
    text=re.sub(r'\s+','',content)
    candidates=[]
    patterns=[(r'每10股(?:派(?:发|送)?|分配)(?:人民币|现金红利|现金股利|现金|人民币现金){0,2}([0-9]+(?:\.[0-9]+)?)(?:元|人民币)',Decimal(10)),
              (r'(?:A股)?每股(?:派(?:发|送)?(?:人民币|现金红利|现金股利|现金){0,2}|现金红利)([0-9]+(?:\.[0-9]+)?)元',Decimal(1))]
    for pattern,unit in patterns:
        for match in re.finditer(pattern,text):
            fragment=text[max(0,match.start()-15):match.end()+35]
            before=text[max(0,match.start()-8):match.start()]
            if any(t in before for t in ('扣税后','税后','补缴','实际派发','免税')):
                continue
            if ('含税' not in text[match.end():match.end()+20] and '税前' not in before
                    and not re.search(r'向(?:全体|参与分配的)股东$',text[max(0,match.start()-16):match.start()])):
                continue
            value=Decimal(match[1])/unit
            candidates.append({'cashPerShare':str(value),'evidence':fragment})
    return {'expectedCashPerShare':expected,'matchesExpected':any(abs(Decimal(r['cashPerShare'])-Decimal(str(expected)))<=Decimal('.00000001') for r in candidates),
        'candidates':candidates,'parserVersion':ECONOMIC_PARSER_VERSION}


def issuer_jobs():
    report=read(WORK/'corporate-actions.json')
    master=read(BASE/'security-master.json')
    stocks={r['code']:r for r in master['records']}
    aliases={a['oldCode']:a['newCode'] for a in master['aliases']}
    payments=collections.defaultdict(list)
    for r in read(WORK/'dividend-main.json')['rows']:
        payments[(aliases.get(r['SECURITY_CODE'],r['SECURITY_CODE']),str(r.get('EX_DIVIDEND_DATE') or '')[:10])].append(r)
    jobs={}
    for code,actions in report['actions'].items():
        for action in actions:
            if not action.get('unresolved'):
                continue
            ex=action['dividOperateDate']
            notices=sorted({str(r['NOTICE_DATE'])[:10] for r in payments[(code,ex)] if r.get('NOTICE_DATE')})
            if not notices:
                raise ValueError(code+' '+ex+'缺少实施方案公告日期，不能任意扩大检索')
            jobs[(code,ex)]={'code':code,'exDate':ex,'recordDate':action['dividRegistDate'],
                'exchange':stocks[code]['exchange'],'noticeDates':notices,
                'expectedCash':action['dividCashPsBeforeTax'],
                'expectedBonus':str(Decimal(action['dividStocksPs'])+Decimal(action['dividReserveToStockPs'])),
                'sourceCodes':sorted({code,*stocks[code].get('historicalCodes',[])})}
    return [jobs[k] for k in sorted(jobs)]


def collect(workers=2,limit=None,fallback=False):
    source=Sources()
    mapping=read(WORK/'sources/cninfo-all-a-stock.json',{}).get('data',{}).get('stockList',[])
    orgs={r['code']:r['orgId'] for r in mapping}
    jobs=issuer_jobs()
    if limit:
        jobs=jobs[:limit]
    def fetch(job):
        target=WORK/'listing-notices'/(job['code']+'-'+job['exDate']+'.json')
        previous=read(target)
        if previous and previous.get('status')=='passed' and previous.get('parserVersion')==PARSER_VERSION and previous.get('officialPdf') and not fallback:
            return previous
        records={}
        receipts=[]
        for notice in job['noticeDates']:
            start=(date.fromisoformat(notice)-timedelta(days=2)).isoformat()
            end=job['exDate'] if fallback else min(job['exDate'],(date.fromisoformat(notice)+timedelta(days=2)).isoformat())
            page,total,seen,raw_count=1,None,set(),0
            while True:
                params={'pageNum':str(page),'pageSize':'30','column':{'sh':'sse','sz':'szse','bj':'bj'}[job['exchange']],
                    'plate':job['exchange'],'tabName':'fulltext',
                    'stock':job['code']+','+orgs[job['code']] if job['code'] in orgs else '',
                    'searchkey':'' if job['code'] in orgs else job['code'],'category':'',
                    'seDate':start+'~'+end,'sortName':'time','sortType':'asc','isHLtitle':'false'}
                raw=source.fetch('issuer-pdf-index/'+job['code']+'-'+notice+('-fallback' if fallback else '-stock')+'-p'+str(page),
                    'https://www.cninfo.com.cn/new/hisAnnouncement/query',params,method='POST',form=True)
                data=raw.get('data') or {}
                if not isinstance(data.get('totalAnnouncement'),int):
                    raise ValueError('发行人公告索引没有有效计数')
                if total is None:
                    total=data['totalAnnouncement']
                elif total!=data['totalAnnouncement']:
                    raise ValueError('公告检索分页计数变化')
                current=data.get('announcements') or []
                raw_count+=len(current)
                receipts.append({'source':raw['source'],'parameters':params,'sha256':raw['sha256'],'total':total,'rows':len(current)})
                for row in current:
                    identity=(row['secCode'],row['announcementId'])
                    if identity in seen:
                        raise ValueError('公告索引分页重复')
                    seen.add(identity)
                    published=row['adjunctUrl'].split('/')[1]
                    if not start<=published<=end:
                        raise ValueError('公告日期筛选未生效')
                    # 关键词检索可能命中其他发行人正文中的该代码；不能混入目标证券。
                    if row['secCode'] not in job['sourceCodes']:
                        continue
                    title=re.sub('<[^>]+>','',row['announcementTitle'])
                    if (('实施' in title and any(k in title for k in ('权益分派','权益分配','分红','利润分配','资本公积','送转')))
                            or (fallback and '上市' in title and any(k in title for k in ('送股','红股','送转','转增','分派')))):
                        records[row['announcementId']]=row
                if not data.get('hasMore'):
                    if raw_count!=total:
                        raise ValueError('公告索引有缺页')
                    break
                page+=1
                if not current or page>(total+29)//30:
                    raise ValueError('公告分页结构无效')
        candidates=[]
        for identifier,row in sorted(records.items()):
            raw=source.fetch('issuer-pdfs/'+identifier,'https://static.cninfo.com.cn/'+row['adjunctUrl'],binary=True)
            path=WORK/raw['binaryFile']
            content,text_path=pdf_text(path)
            compact=re.sub(r'\s+','',content)
            all_dates={v for _,_,v in dates(compact)}
            matches=job['exDate'] in all_dates and job['recordDate'] in all_dates and any(code in compact for code in job['sourceCodes'])
            listing,evidence=listing_dates(content,job['exDate'],job['recordDate']) if matches else (None,[])
            economics=economic_cash_evidence(content,job['expectedCash']) if matches else None
            candidates.append({'announcementId':identifier,'date':listing,'evidence':evidence,
                'source':raw['source'],'sha256':raw['sha256'],'pdfFile':raw['binaryFile'],
                'textFile':str(text_path.relative_to(WORK)).replace('\\','/'),'title':row['announcementTitle'],
                'identityAndDatesMatched':matches,'economicEvidence':economics})
        values={r['date'] for r in candidates if r.get('date')}
        listing=next(iter(values)) if len(values)==1 else None
        economic_confirmed=any((c.get('economicEvidence') or {}).get('matchesExpected') for c in candidates)
        result={**job,'listingDate':listing,'status':'passed' if listing or (Decimal(job['expectedBonus'])==0 and economic_confirmed) else 'unresolved','candidates':candidates,
            'parserVersion':PARSER_VERSION,'officialPdf':True,'indexReceipts':receipts}
        atomic(target,result)
        return result
    results=[]
    iterator=iter(jobs)
    with ThreadPoolExecutor(max_workers=workers) as pool:
        pending={}
        def submit():
            job=next(iterator,None)
            if job is not None:
                pending[pool.submit(fetch,job)]=job
        for _ in range(workers):
            submit()
        while pending:
            done,_=wait(pending,return_when=FIRST_COMPLETED)
            for future in done:
                job=pending.pop(future)
                try:
                    result=future.result()
                except (requests.RequestException,ValueError) as error:
                    result={**job,'status':'fetch_failed','error':str(error)[:240]}
                    policy=read(WORK/'source-policy.json',{'disabledHosts':{}})
                    if any(h in policy['disabledHosts'] for h in ('www.cninfo.com.cn','static.cninfo.com.cn')):
                        results.append(result)
                        for task in pending:
                            task.cancel()
                        raise RuntimeError('官方公告源拒绝或连续失败，停止当前批次') from error
                results.append(result)
                submit()
            if len(results)%10<len(done) or not pending:
                status={'phase':'official_issuer_share_listing_dates','processed':len(results),'total':len(jobs),
                    'resolved':sum(r['status']=='passed' for r in results),'unresolved':sum(r['status']!='passed' for r in results),
                    'updatedAt':datetime.now(timezone.utc).isoformat()}
                atomic(WORK/'issuer-pdf-progress.json',status)
                print(json.dumps(status),flush=True)
    atomic(WORK/'issuer-pdf-collection.json',{'total':len(jobs),'results':results})


def reparse():
    counts=collections.Counter()
    for path in (WORK/'listing-notices').glob('*.json'):
        result=read(path)
        if not result.get('officialPdf') or (result.get('parserVersion')==PARSER_VERSION and result.get('economicParserVersion')==ECONOMIC_PARSER_VERSION):
            continue
        values=set()
        for candidate in result['candidates']:
            if not candidate.get('textFile'):
                continue
            content=(WORK/candidate['textFile']).read_text(encoding='utf-8')
            compact=re.sub(r'\s+','',content)
            all_dates={v for _,_,v in dates(compact)}
            matches=result['exDate'] in all_dates and result['recordDate'] in all_dates and any(code in compact for code in result['sourceCodes'])
            listing,evidence=listing_dates(content,result['exDate'],result['recordDate']) if matches else (None,[])
            candidate.update(date=listing,evidence=evidence,identityAndDatesMatched=matches)
            if matches and result.get('expectedCash') is not None:
                candidate['economicEvidence']=economic_cash_evidence(content,result['expectedCash'])
            if listing:
                values.add(listing)
        listing=next(iter(values)) if len(values)==1 else None
        result['previousParserVersion']=result['parserVersion']
        result['previousListingDate']=result['listingDate']
        economic_confirmed=any((c.get('economicEvidence') or {}).get('matchesExpected') for c in result['candidates'])
        result.update(listingDate=listing,status='passed' if listing or (result.get('expectedBonus')=='0' and economic_confirmed) else 'unresolved',parserVersion=PARSER_VERSION,economicParserVersion=ECONOMIC_PARSER_VERSION)
        atomic(path,result)
        counts['processed']+=1
        counts['resolved']+=bool(listing)
    print(json.dumps({'phase':'offline_issuer_pdf_reparse','counts':dict(counts)}),flush=True)


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--workers',type=int,choices=[1,2],default=2)
    parser.add_argument('--limit',type=int)
    parser.add_argument('--reparse',action='store_true')
    parser.add_argument('--fallback',action='store_true')
    args=parser.parse_args()
    reparse() if args.reparse else collect(args.workers,args.limit,args.fallback)
