"""从发行人权益分派实施公告提取送转股上市日，不用除权日代填。"""
import argparse
import collections
import json
import re
from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED
from datetime import date, datetime, timezone
import requests

from annual_completion_sources import Sources, BASE, WORK
from prepare_long_backtest import atomic, read

DATE = r'(20\d{2})\s*(?:年|[-/\.])\s*(\d{1,2})\s*(?:月|[-/\.])\s*(\d{1,2})(?:\s*日)?(?=$|[^0-9]|20\d{2}(?:年|[-/\.]))'
PARSER_VERSION = 3


def dates(text):
    result=[]
    for match in re.finditer(DATE,text):
        try:
            value=date(*map(int,match.groups())).isoformat()
            result.append((match.start(),match.end(),value))
        except ValueError:
            pass
    return result


def listing_dates(content, ex_date, record_date):
    content=re.sub('<[^>]+>',' ',content)
    content=re.sub(r'\s+','',content)
    candidates=[]
    anchors=list(re.finditer(r'(?:新增(?:无限售条件)?(?:可流通)?(?:流通)?股份|(?:本次)?所[送转][^。；\n]{0,30}|转增(?:的)?[^。；\n]{0,35}|无限售条件流通股[^。；\n]{0,20})[^。；\n]{0,35}(?:上市(?:流通|交易)?(?:日|日期|时间)?|起始交易日)',content))
    for anchor in anchors:
        share_classes=re.findall(r'([ABH])股',content[max(0,anchor.start()-18):anchor.end()])
        if share_classes and share_classes[-1] in ('B','H'):
            continue
        fragment=content[anchor.end():anchor.end()+200]
        values=dates(fragment)
        if values and values[0][0]<45 and values[0][2]>=ex_date:
            candidates.append({'date':values[0][2],'evidence':content[max(0,anchor.start()-25):anchor.end()+values[0][1]+20], 'method':'explicit_listing_sentence'})
        # 沪市公告经常把三列日期放在表头之后：登记日、除权日、股份上市日。
        if '上市' in anchor.group():
            for first, second, third in zip(values,values[1:],values[2:]):
                if first[2]==record_date and second[2]==ex_date and third[2]>=ex_date:
                    candidates.append({'date':third[2],'evidence':content[max(0,anchor.start()-100):anchor.end()+third[1]+20], 'method':'record_ex_listing_table'})
    unique={r['date'] for r in candidates}
    return next(iter(unique)) if len(unique)==1 else None,candidates


def collect(workers=2,limit=None):
    report=read(WORK/'corporate-actions.json')
    source=Sources()
    jobs=[]
    payments=read(WORK/'dividend-main.json')['rows']
    aliases={a['oldCode']:a['newCode'] for a in read(BASE/'security-master.json')['aliases']}
    payments_by=collections.defaultdict(list)
    for row in payments:
        code=aliases.get(row['SECURITY_CODE'],row['SECURITY_CODE'])
        ex=str(row.get('EX_DIVIDEND_DATE') or '')[:10]
        payments_by[(code,ex)].append(row)
    for code, actions in report['actions'].items():
        for action in actions:
            if not any('红股上市日' in error for error in action.get('unresolved',[])):
                continue
            rows=payments_by[(code,action['dividOperateDate'])]
            rows=[r for r in rows if r.get('ASSIGN_PROGRESS')=='实施方案' and r.get('INFO_CODE')]
            info=sorted({r['INFO_CODE'] for r in rows})
            jobs.append({'code':code,'exDate':action['dividOperateDate'],'recordDate':action['dividRegistDate'],'infoCodes':info})
    jobs.sort(key=lambda r:(r['code'],r['exDate']))
    if limit:
        jobs=jobs[:limit]
    def fetch(job):
        target=WORK/'listing-notices'/(job['code']+'-'+job['exDate']+'.json')
        previous=read(target)
        if previous and previous.get('status')=='passed' and previous.get('parserVersion')==PARSER_VERSION:
            return previous
        candidates=[]
        for info in job['infoCodes']:
            for attempt in range(2):
                try:
                    raw=source.fetch('listing-notices/'+info,'https://np-cnotice-stock.eastmoney.com/api/content/ann',
                        {'art_code':info,'client_source':'web','page_index':'1'},'https://data.eastmoney.com/')
                    break
                except (requests.ConnectionError,requests.Timeout):
                    if attempt:
                        raise
            data=(raw.get('data') or {}).get('data') or {}
            content=data.get('notice_content','')
            title=data.get('notice_title','')
            if not content or not any(s in title for s in ('权益分派','分红','利润分配','资本公积','送转','分派实施')):
                candidates.append({'infoCode':info,'error':'来源没有返回权益实施公告正文','title':title})
                continue
            day,evidence=listing_dates(content,job['exDate'],job['recordDate'])
            candidates.append({'infoCode':info,'date':day,'evidence':evidence,'sha256':raw['sha256'],'source':raw['source'],'title':title})
        values={r['date'] for r in candidates if r.get('date')}
        day=next(iter(values)) if len(values)==1 else None
        result={**job,'listingDate':day,'status':'passed' if day else 'unresolved','candidates':candidates,'parserVersion':PARSER_VERSION}
        atomic(target,result)
        return result
    iterator=iter(jobs)
    results=[]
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
                    result={**job,'status':'fetch_failed','error':str(error)[:220]}
                    policy=read(WORK/'source-policy.json',{'disabledHosts':{}})
                    if 'np-cnotice-stock.eastmoney.com' in policy['disabledHosts']:
                        results.append(result)
                        for task in pending:
                            task.cancel()
                        raise RuntimeError('公告来源已拒绝访问或连续失败熔断，停止当前批次') from error
                results.append(result)
                submit()
            if len(results)%20<len(done) or not pending:
                status={'phase':'issuer_listing_dates','processed':len(results),'total':len(jobs),
                    'resolved':sum(r['status']=='passed' for r in results),'unresolved':sum(r['status']!='passed' for r in results),
                    'updatedAt':datetime.now(timezone.utc).isoformat()}
                atomic(WORK/'listing-notice-progress.json',status)
                print(json.dumps(status),flush=True)
    atomic(WORK/'listing-notice-collection.json',{'total':len(jobs),'results':results})


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--workers',type=int,choices=[1,2],default=2)
    parser.add_argument('--limit',type=int)
    args=parser.parse_args()
    collect(args.workers,args.limit)
