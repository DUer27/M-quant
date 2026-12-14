"""复取八个报表输入均缺失的报告原件。相同内容复用原文件，有变化的版本独立隔离。"""
import hashlib
import json
import re
import sqlite3
import time
from datetime import datetime, timezone, timedelta
from concurrent.futures import ThreadPoolExecutor
import requests

from cache_cninfo_statement_pages import ROOT, STORE, AUDIT, DOWNLOAD, read, sha256, atomic
from parse_cninfo_consolidated import SUPPLEMENT, REQUIRED, reports

BASE=AUDIT.parent/'recollect-20261214/pdf-check'
OUT=BASE/'manifest.json'


def stamp():
    return datetime.now(timezone(timedelta(hours=8))).isoformat()


def get_tasks(db):
    docs={v['announcementId']:v for file in (DOWNLOAD,SUPPLEMENT) for c,r in reports(read(file)) for v in [r,*r['alternateOriginals']]}
    todo=[]
    con=sqlite3.connect(db.as_uri()+'?mode=ro',uri=True)
    for c,p,raw in con.execute('SELECT code,period,sourceJson FROM quarter ORDER BY code,period'):
        r=json.loads(raw)
        if any(k in r for k in REQUIRED):
            continue
        for ref in r['sources']:
            doc=docs[ref['announcementId']]
            if doc['sha256']!=ref['sha256']:
                raise ValueError('原件索引已变更')
            todo.append(dict(code=c,period=p,announcementId=ref['announcementId'],url=doc['source'],
                             file=doc['file'],oldSha256=ref['sha256']))
    con.close()
    return todo


def get_one(job):
    if not re.fullmatch(r'https://static\.cninfo\.com\.cn/finalpage/\d{4}-\d\d-\d\d/\d+\.[pP][dD][fF]',job['url']):
        raise ValueError('来源不在原件档案范围')
    local=ROOT/job['file']
    if sha256(local)!=job['oldSha256']:
        raise ValueError('本机缓存指纹变更')
    for attempt in range(3):
        try:
            time.sleep(.65+attempt*3)
            with requests.get(job['url'],headers={'User-Agent':'Mozilla/5.0','Referer':'https://www.cninfo.com.cn/'},
                              timeout=(7,45)) as r:
                r.raise_for_status()
                data=r.content
                if not data.startswith(b'%PDF') or b'%%EOF' not in data[-8192:]:
                    raise ValueError('未返回完整PDF')
                digest=hashlib.sha256(data).hexdigest()
                changed=digest!=job['oldSha256']
                if changed:
                    copy=BASE/(digest+'.pdf')
                    if not copy.exists():
                        copy.write_bytes(data)
                return dict(job,checkedAt=stamp(),status='changed_for_review' if changed else 'same',
                            http=r.status_code,bytes=len(data),sha256=digest,attempts=attempt+1)
        except (requests.RequestException, ValueError) as error:
            problem=str(error)
    return dict(job,checkedAt=stamp(),status='failed',error=problem)


def main():
    db=STORE/'candidate-indicators.sqlite'
    digest=sha256(db)
    tasks=get_tasks(db)
    prior=read(OUT) if OUT.exists() else {}
    if prior and prior['databaseSha256']!=digest:
        raise ValueError('候选库版本已变化')
    done={r['announcementId']:r for r in prior.get('reports',[]) if r['status']!='failed'}
    def save():
        data=list(done.values())
        result=dict(checkedAt=stamp(),databaseSha256=digest,targetPeriods=len({(x['code'],x['period']) for x in tasks}),
                    targetFiles=len(tasks),processed=len(data),failed=sum(r['status']=='failed' for r in data),
                    same=sum(r['status']=='same' for r in data),changed=sum(r['status']=='changed_for_review' for r in data))
        atomic(OUT,dict(result,reports=data))
        if len(data)%10==0 or len(data)==len(tasks):
            print(json.dumps(result),flush=True)
    BASE.mkdir(parents=True,exist_ok=True)
    save()
    with ThreadPoolExecutor(max_workers=2) as pool:
        for item in pool.map(get_one,[r for r in tasks if r['announcementId'] not in done]):
            done[item['announcementId']]=item
            save()
    if any(r['status']=='failed' for r in done.values()):
        raise SystemExit(1)


if __name__=='__main__':
    main()

