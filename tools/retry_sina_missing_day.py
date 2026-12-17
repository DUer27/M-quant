"""只请求缺失日附近的新浪分单原页。逐只复核前后日期、基线数据、来源和指纹，不发布策略输入。"""
import argparse
import csv
import gzip
import hashlib
import json
import os
import time
from collections import Counter
from contextlib import contextmanager
from datetime import date
from decimal import Decimal
from pathlib import Path

import requests

from audit_sina_flow_history import ENDPOINT, FIELDS, ROOT, symbol, evidence, read, sha256
from recollect_sina_phase12 import DEST as PREVIOUS, TARGET, now, valid

OUT = ROOT / 'outputs/audits/flow-retry-20261215/sina'
PRECHECK = ROOT / 'outputs/audits/three-year-gaps-20261215/flow/sina-recheck'
KEYS = ROOT / 'outputs/audits/finish16-20261214/flow-search/requirements.json'


def save(path, item):
    data = json.dumps(item, ensure_ascii=False, allow_nan=False, indent=2).encode('utf8')
    tmp = path.with_suffix('.writing')
    tmp.write_bytes(data)
    tmp.replace(path)


def verify(item):
    path = ROOT / item['file']
    if sha256(path) != item['sha256']:
        raise ValueError('证据指纹变化 ' + str(path))
    return path


@contextmanager
def single_writer():
    with (OUT/'run.lock').open('a+b') as stream:
        stream.seek(0)
        if os.name == 'nt':
            import msvcrt
            msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def load_targets():
    req = read(KEYS)
    pairs = verify(req['output'])
    with pairs.open(encoding='utf-8-sig', newline='') as stream:
        selected = {r['code'] for r in csv.DictReader(stream) if r['date']==TARGET and r['isWarmup']=='0'}
    gap_path = PRECHECK/'gaps.csv'
    with gap_path.open(encoding='utf-8-sig', newline='') as stream:
        gaps = [(r['date'],r['code'],r['issue']) for r in csv.DictReader(stream)]
    previous = read(PREVIOUS/'summary.json')
    manifest = verify(previous['manifest'])
    records = {row['code']:row for row in read(manifest)['sources'] if row['gapDayRequired']}
    if (sorted(gaps)!=sorted((TARGET,c,'missing') for c in selected) or len(selected)!=300
            or set(records)!=selected or previous['gapValid']!=0 or req['requiredRows']!=219332):
        raise ValueError('待补名单和已核验清单有变化，需要重新核对')
    return records,[evidence(f) for f in (gap_path,KEYS,pairs,manifest,Path(__file__).resolve())]


def choose_page(old):
    offset = sum(r['opendate']>TARGET for r in old)
    size = max((56,60,64,70,80), key=lambda n: min(offset%n,n-offset%n)/n)
    return offset//size+1, size


def diff(raw, prior):
    dates = [r['opendate'] for r in raw]
    if (not dates or dates!=sorted(set(dates),reverse=True) or
            any(date.fromisoformat(d).isoformat()!=d for d in dates)):
        raise ValueError('返回日期无效、乱序或有重复')
    old = {r['opendate']:r for r in prior}
    changed, same = [],[]
    for row in raw:
        d = row['opendate']
        if d not in old:
            continue
        if (not valid(row) or not valid(old[d]) or
                any(Decimal(str(row[k]))!=Decimal(str(old[d][k])) for k in FIELDS)):
            changed.append(d)
        else:
            same.append(d)
    anchor = any(d<TARGET for d in same) and any(d>TARGET for d in same)
    if not anchor:
        raise ValueError('返回数据未能匹配目标日前后同一证券的记录')
    match = next((r for r in raw if r['opendate']==TARGET),None)
    return dict(first=dates[-1],last=dates[0],count=len(raw),same=len(same),changed=changed,
                before=max(d for d in same if d<TARGET),after=min(d for d in same if d>TARGET),
                present=match is not None,recovered=bool(match and valid(match)),
                rawTarget=match)


def request_page(session,code,record,offline):
    old_path = verify(record)
    old_data = gzip.decompress(old_path.read_bytes())
    if hashlib.sha256(old_data).hexdigest()!=record['responseSha256'] or record['parameters']['daima']!=symbol(code):
        raise ValueError('基准证券或响应指纹不符')
    old = json.loads(old_data)
    page,num=choose_page(old)
    params = dict(page=page,num=num,sort='opendate',asc=0,daima=symbol(code))
    raw = OUT/'raw'/(symbol(code)+'.json.gz')
    meta = raw.with_suffix('.meta')
    if meta.exists():
        item=read(meta)
        if item['code']!=code or item['parameters']!=params or verify(item)!=raw:
            raise ValueError('复采缓存身份不符')
        payload=gzip.decompress(raw.read_bytes())
        if hashlib.sha256(payload).hexdigest()!=item['responseSha256']:
            raise ValueError('复采原始响应不符')
        return item|diff(json.loads(payload),old)
    if offline:
        raise ValueError('未取得该证券新原页')
    errors = []
    for attempt in range(3):
        started=now()
        try:
            resp = session.get(ENDPOINT,params=params,timeout=(6,16))
            if resp.status_code in (401,403,429):
                raise PermissionError('公开接口受限 HTTP '+str(resp.status_code))
            resp.raise_for_status()
            payload=resp.content
            parsed=json.loads(payload)
            if not isinstance(parsed,list) or not parsed:
                raise ValueError('无有效数组')
            comparison=diff(parsed,old)
            break
        except (requests.RequestException,json.JSONDecodeError) as e:
            errors.append(type(e).__name__)
            if attempt==2:
                raise ValueError('传输失败 '+str(errors)) from e
            time.sleep(2**(attempt+1))
    tmp=raw.with_suffix('.new')
    tmp.write_bytes(gzip.compress(payload,compresslevel=5,mtime=0))
    tmp.replace(raw)
    item=dict(code=code,parameters=params,url=resp.url,started=started,received=now(),retryErrors=errors,
              httpStatus=resp.status_code,responseSha256=hashlib.sha256(payload).hexdigest(),**evidence(raw))
    save(meta,item)
    return item|comparison


def run(offline=False):
    old,refs=load_targets()
    ledger,failed=[],[]
    start=now()
    codes=sorted(old)
    # 首先覆盖两个交易所及较短的历史页，然后依次对账其余成分。
    early=list(dict.fromkeys(['000001','600519']+[c for c in codes if old[c]['rows']<1000]))
    order=[c for c in early if c in old]+[c for c in codes if c not in early]
    consecutive=0
    with requests.Session() as session:
        session.headers.update({'User-Agent':'Mozilla/5.0','Referer':'https://vip.stock.finance.sina.com.cn/moneyflow/'})
        for i,code in enumerate(order,1):
            tm=time.monotonic()
            cached=(OUT/'raw'/(symbol(code)+'.json.meta')).exists()
            stop=False
            try:
                row=request_page(session,code,old[code],offline)
                ledger.append(row)
                consecutive=0
            except Exception as e:
                consecutive+=1
                failed.append(dict(code=code,error=str(e),time=now()))
                stop=isinstance(e,PermissionError) or consecutive>=3
            if offline and failed:
                raise ValueError(failed[-1])
            if stop or i in (1,2,len(order)) or i%10==0 or consecutive:
                counts=Counter((x['before'],x['after']) for x in ledger)
                report=dict(schema='mquant-sina-gap-page-audit.v1',target=TARGET,started=start,updated=now(),
                            status='incomplete' if stop or (i==len(order) and failed) else 'checked' if i==len(order) else 'collecting',
                            requested=len(order),attempted=i,validated=len(ledger),failed=failed,remaining=len(order)-i,
                            newlyDownloaded=sum(r['started']>=start for r in ledger),
                            rawRows=sum(r['count'] for r in ledger),same=sum(r['same'] for r in ledger),
                            changed=sum(len(r['changed']) for r in ledger),targetPresent=sum(r['present'] for r in ledger),
                            recovered=sum(r['recovered'] for r in ledger),
                            confirmedAbsent=sum(not r['present'] for r in ledger),
                            neighbors=[dict(before=a,after=b,count=n) for (a,b),n in counts.most_common()],
                            references=refs,joinquantEquivalent=False,availableAtProven=False,
                            snapshotPublished=False,backtestExecuted=False)
                if not offline:
                    save(OUT/'manifest.json',dict(**report,items=ledger))
                    save(OUT/'summary.json',dict(**report,manifest=evidence(OUT/'manifest.json')))
                    print(now(),i,code,'verified',len(ledger),'found',report['recovered'],'errors',failed[-1:],flush=True)
                if stop:
                    break
            if not cached and not offline and i<len(order):
                time.sleep(max(0,1.05-(time.monotonic()-tm)))
    if offline:
        receipt=read(OUT/'summary.json')
        saved=read(verify(receipt['manifest']))
        if saved['items']!=ledger or receipt['references']!=refs or len(ledger)!=300:
            raise ValueError('在线清单和独立回读不一致')
        save(OUT/'readback.json',dict(**report,verifiedManifest=receipt['manifest'],offlineReadback=True))
        print('复核结束',len(ledger),'份，目标日找回',report['recovered'],'条')
    if failed:
        raise SystemExit(2)


if __name__=='__main__':
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--verify',action='store_true',help='只在本地核实新原件和字段')
    opt=cli.parse_args()
    (OUT/'raw').mkdir(parents=True,exist_ok=True)
    with single_writer():
        run(opt.verify)
