"""独立复采新浪的沪深300历史分单，只读基线，按真实成分和五日预热核对。"""
from __future__ import annotations

import gzip
import hashlib
import json
import math
import os
import sqlite3
import time
from collections import Counter, defaultdict
from contextlib import closing
from datetime import datetime, timezone, timedelta
from decimal import Decimal
from pathlib import Path

import requests

from audit_sina_flow_history import ROOT, AUDIT, OUT, TARGET_MEMBERS, ENDPOINT, FIELDS, read, sha256, symbol, evidence

DEST = ROOT / 'outputs/audits/recollect-20261214/flow'
RAW = DEST / 'raw'
ORIGINAL = OUT / 'raw.sqlite'
TARGET = '2024-07-16'
TZ = timezone(timedelta(hours=8))


def now():
    return datetime.now(TZ).isoformat(timespec='milliseconds')


def atomic(path, data):
    path = DEST / path
    tmp = path.with_suffix('.part')
    tmp.write_text(json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(',', ':')), encoding='utf-8')
    tmp.replace(path)


def request(session, code):
    raw = RAW / (symbol(code) + '.json.gz')
    meta = raw.with_suffix('.meta')
    params = {'page': 1, 'num': 1500, 'sort': 'opendate', 'asc': 0, 'daima': symbol(code)}
    if raw.exists() and meta.exists():
        result = read(meta)
        if sha256(raw) != result['sha256'] or result['parameters'] != params:
            raise ValueError('缓存指纹或证券不符')
        content = gzip.decompress(raw.read_bytes())
        if hashlib.sha256(content).hexdigest() != result['responseSha256']:
            raise ValueError('返回原始内容与指纹不符')
        return result, json.loads(content)
    problems = []
    for n in range(3):
        started = now()
        try:
            response = session.get(ENDPOINT, params=params, timeout=(6, 22))
            if response.status_code in (401, 403, 429):
                raise PermissionError(f'公开接口受限 HTTP {response.status_code}')
            response.raise_for_status()
            rows = response.json()
            if not isinstance(rows, list) or not rows:
                raise ValueError('没有返回资金流数组')
            dates = [row['opendate'] for row in rows]
            if dates != sorted(set(dates), reverse=True):
                raise ValueError('日期乱序或重复')
            payload = response.content
            tmp = raw.with_suffix('.downloading')
            tmp.write_bytes(gzip.compress(payload, compresslevel=5, mtime=0))
            tmp.replace(raw)
            result = dict(code=code, parameters=params, source=response.url, requestedAt=started,
                          receivedAt=now(), httpStatus=response.status_code, rows=len(rows),
                          firstDate=dates[-1], lastDate=dates[0], retryErrors=problems,
                          responseSha256=hashlib.sha256(payload).hexdigest(), **evidence(raw))
            atomic(meta, result)
            return result, rows
        except (requests.RequestException, ValueError, KeyError, TypeError) as exc:
            problems.append(dict(time=started, error=str(exc)))
            if n < 2:
                time.sleep(3 * (n+1))
    raise ValueError(problems)


def valid(row):
    try:
        return all(not isinstance(row[k], bool) and math.isfinite(float(row[k])) for k in FIELDS)
    except (KeyError, TypeError, ValueError, OverflowError):
        return False


def compare(db, code, needed, rows, active_dates):
    baseline = {day: values for day, *values in db.execute(
        'SELECT date,' + ','.join(FIELDS) + ' FROM raw_flow WHERE code=? AND valid=1', (code,)) if day in needed}
    current = {row['opendate']: row for row in rows if row['opendate'] in needed}
    invalid = sorted(day for day in current if not valid(current[day]))
    found = set(current) - set(invalid)
    previous = set(baseline)
    changes = {}
    for day in sorted(found & previous):
        changed = [field for field, old in zip(FIELDS, baseline[day]) if
                   str(current[day][field]) != old and Decimal(str(current[day][field])) != Decimal(old)]
        if changed:
            changes[day] = changed
    return dict(required=len(needed), covered=len(found), originalValid=len(previous),
                verifiedSame=len(found & previous) - len(changes), changes=changes, invalid=invalid,
                recovered=sorted(found - previous), lost=sorted(previous - found), missing=sorted(needed - found),
                gapDayPresent=TARGET in current, gapDayRequired=TARGET in needed, gapDayValid=TARGET in found,
                memberRequired=len(active_dates), memberValid=len(found & active_dates))


def run():
    from prepare_verified_flow_factors import project_context, expected_observations
    RAW.mkdir(parents=True, exist_ok=True)
    started = now()
    original = read(AUDIT / 'coverage.json')['artifacts'][0]
    if original != evidence(ORIGINAL):
        raise ValueError('基线资金流库指纹不一致')
    _, pairs, active = expected_observations(*project_context())
    required, trading = defaultdict(set), defaultdict(set)
    for day, code in pairs:
        required[code].add(day)
    for day, codes in active.items():
        for code in codes:
            trading[code].add(day)
    codes = sorted(required, key=lambda code: (TARGET not in required[code], code))
    if len(codes) != 369 or len(pairs) != 219332 or len(active[TARGET]) != 300:
        raise ValueError('股票池或预热身份已变化')
    source_evidence = [original, evidence(TARGET_MEMBERS), evidence(AUDIT / 'verified-flow-check.json'),
                       evidence(Path(__file__).resolve()), evidence(Path(__file__).with_name('prepare_verified_flow_factors.py'))]
    ledger, errors = [], []
    processed, succeeded = 0, 0
    consecutive_failures = 0
    aborted = False
    with closing(sqlite3.connect(ORIGINAL.as_uri() + '?mode=ro', uri=True)) as db, requests.Session() as session:
        session.headers.update({'User-Agent': 'Mozilla/5.0', 'Referer': 'https://vip.stock.finance.sina.com.cn/moneyflow/'})
        for code in codes:
            before = time.monotonic()
            cached = (RAW / (symbol(code) + '.json.meta')).exists()
            try:
                info, rows = request(session, code)
                delta = compare(db, code, required[code], rows, trading[code])
                ledger.append(dict(**info, **delta))
                consecutive_failures = 0
                succeeded += 1
            except Exception as exc:
                errors.append(dict(code=code, message=str(exc), time=now()))
                consecutive_failures += 1
                aborted = isinstance(exc, PermissionError) or consecutive_failures >= 3
            processed += 1
            def total(field):
                return sum(item[field] for item in ledger)
            def entries(field):
                return sum(len(item[field]) for item in ledger)
            summary = dict(schema='mquant-sina-recollection.v1', startedAt=started, updatedAt=now(),
                           status='paused' if aborted else 'collecting' if processed < len(codes)
                           else 'incomplete' if errors else 'raw_recollected',
                           targetSecurities=len(codes), attempted=processed, succeeded=succeeded,
                           failed=len(errors), remaining=len(codes)-processed, requiredRows=len(pairs),
                           windowStart=min(pairs)[0], windowEnd=max(pairs)[0],
                           memberDaysRequired=sum(map(len, trading.values())),
                           memberDaysValid=total('memberValid'), requiredChecked=total('required'),
                           currentValid=total('covered'), previousValid=total('originalValid'),
                           recovered=entries('recovered'), lost=entries('lost'), changed=entries('changes'),
                           identical=total('verifiedSame'), invalid=entries('invalid'), missing=entries('missing'),
                           gapDate=TARGET, gapRequired=300, gapChecked=total('gapDayRequired'),
                           gapValid=total('gapDayValid'),
                           missingByDate=Counter(d for r in ledger for d in r['missing']),
                           verifiedSourceFiles=source_evidence, failures=errors,
                           unit='CNY', requiredUnit='CNY_10000', claimVerified=False,
                           joinquantClassificationVerified=False, availableAtVerified=False,
                           decisionTime='18:30+08:00', joinquantDocumentedUpdate='20:00+08:00',
                           note='仅核对新浪原字段及数值变化。采集时刻不能证明历史发布时刻。未填补或替代任何策略输入。',
                           backtestExecuted=False, strategySnapshotPublished=False)
            atomic('manifest.json', dict(**summary, sources=ledger))
            atomic('summary.json', dict(**summary, manifest=evidence(DEST/'manifest.json')))
            if processed % 15 == 0 or processed == 1 or processed == len(codes) or errors:
                print(now(), processed, code, succeeded, 'missing', summary['missing'], 'recovered',
                      summary['recovered'], 'changed', summary['changed'], errors[-1:] or '', flush=True)
            if aborted:
                break
            if not cached:
                time.sleep(max(0, 1.05 - (time.monotonic() - before)))
    if errors:
        raise SystemExit('已记录失败，保留已核验的独立缓存')


if __name__ == '__main__':
    DEST.mkdir(parents=True, exist_ok=True)
    # 系统级文件锁会在进程退出时释放，断点续传时无需清除锁文件。
    import msvcrt
    with (DEST / 'run.lock').open('a+b') as lock:
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        run()
