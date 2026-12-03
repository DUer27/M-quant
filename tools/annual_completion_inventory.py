"""只读原始行情，核对历史身份，建立可审计的全A年度工作价格表。"""
import argparse
import collections
import csv
import hashlib
import io
import json
import math
import re
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from annual_completion_sources import BASE, WORK
from prepare_long_backtest import ROOT, atomic, read


def inspect_sources():
    for name in ('eastmoney-bonus-page', 'szse-home'):
        value = read(WORK/'sources'/(name+'.json'), {})
        text = value.get('text', '')
        try:
            text = text.encode('latin1').decode('utf-8')
        except (UnicodeError, ValueError):
            pass
        scripts = re.findall(r'<script[^>]+src\s*=\s*["\x27]([^"\x27]+)', text, re.I)
        links = [(href, re.sub('<[^>]+>', '', title).strip()) for href, title in
                 re.findall(r'<a[^>]+href=["\x27]([^"\x27]+)["\x27][^>]*>(.*?)</a>', text, re.S)
                 if '停' in title]
        print(json.dumps({'id': name, 'reports': sorted(set(re.findall(r'RPT_[A-Z0-9_]+', text))),
                          'length': len(text), 'scripts': scripts, 'suspensionLinks': links[:12],
                          'loadCalls': re.findall(r'changeVertion\(([^)]+)\)',text)[:30],
                          'headerCalls': [text[max(0,m.start()-80):m.start()+100] for m in list(re.finditer('header|\.load\(|include',text))[:8]],
                          'bonusCalls': [text[max(0,m.start()-100):m.start()+160] for m in list(re.finditer(r'ajax|Ajax|Dividend|dividend|\.js',text))[-3:]]}, ensure_ascii=True))


def inventory():
    master = read(BASE/'security-master.json')
    targets = set(master['targetCodes'])
    stocks = [r for r in master['records'] if r['code'] in targets]
    calendar = read(ROOT/'outputs/live-market-data/history-backfill/calendar.json')['dates']
    days = [d for d in calendar if '2021-01-01' <= d <= '2025-12-31']
    day_set = set(days)
    WORK.mkdir(parents=True, exist_ok=True)
    destination = WORK/'prices.sqlite'
    if destination.exists():
        print(json.dumps({'status': 'reused', 'file': str(destination), 'inventory': read(WORK/'raw-inventory.json', {}).get('counts')}, ensure_ascii=True))
        return
    temporary = WORK/'prices.building.sqlite'
    if temporary.exists():
        raise ValueError('已有未完成价格构建，先核对进度再恢复，禁止覆盖')
    connection = sqlite3.connect(temporary)
    connection.executescript('''PRAGMA journal_mode=OFF;
        CREATE TABLE prices(code TEXT,date TEXT,open REAL,high REAL,low REAL,close REAL,volume REAL,amount REAL,source TEXT,source_code TEXT,PRIMARY KEY(code,date)) WITHOUT ROWID;
        CREATE TABLE problems(code TEXT,date TEXT,reason TEXT,details TEXT);
        CREATE TABLE source_files(path TEXT PRIMARY KEY,sha256 TEXT,size INTEGER);
        CREATE INDEX prices_date ON prices(date,code);''')
    counts, detail = collections.Counter(), []
    raw = ROOT/'outputs/live-market-data/history-archive/daily'
    try:
        for index, stock in enumerate(stocks):
            code, observed, problems = stock['code'], {}, []
            codes = sorted(set(stock.get('historicalCodes', [])+[code]))
            for source_code in codes:
                for provider in ('sina-none', 'tencent-none'):
                    path = raw/provider/(source_code+'.csv')
                    if not path.exists():
                        continue
                    content = path.read_bytes()
                    connection.execute('INSERT OR IGNORE INTO source_files VALUES(?,?,?)',
                        (str(path.relative_to(ROOT)).replace('\\', '/'), hashlib.sha256(content).hexdigest(), len(content)))
                    seen = set()
                    for row in csv.DictReader(io.StringIO(content.decode('utf-8-sig'))):
                        day = row.get('date', '')
                        if not days[0] <= day <= days[-1]:
                            continue
                        if day < stock['listed_date'] or stock.get('delisted_date') and day >= stock['delisted_date']:
                            continue
                        try:
                            if row.get('code') != source_code or row.get('adjust') != 'none' or day in seen or day not in day_set:
                                raise ValueError('原价身份、日期或唯一性错误')
                            seen.add(day)
                            values = tuple(float(row[k]) for k in ('open', 'high', 'low', 'close', 'volume', 'amount'))
                            o, h, l, c, v, a = values
                            if not all(math.isfinite(v) for v in values) or min(o,h,l,c) <= 0 or min(v,a) < 0 or h < max(o,c,l) or l > min(o,c,h):
                                raise ValueError('OHLCV数值无效')
                            if row.get('volume_unit') not in ('shares', None):
                                raise ValueError('成交量不是股数单位')
                            if day in observed and observed[day][:6] != values:
                                raise ValueError('历史代码或来源的同日量价冲突')
                            observed[day] = (*values, row.get('source', provider), source_code)
                        except (KeyError, ValueError) as error:
                            problems.append((code, day, str(error), json.dumps(row, ensure_ascii=False)))
            expected = [d for d in days if stock['listed_date'] <= d and (not stock.get('delisted_date') or d < stock['delisted_date'])]
            missing = sorted(set(expected)-observed.keys())
            connection.executemany('INSERT INTO prices VALUES(?,?,?,?,?,?,?,?,?,?)',
                [(code, d, *values) for d, values in sorted(observed.items())])
            connection.executemany('INSERT INTO problems VALUES(?,?,?,?)', problems)
            counts.update(stocks=1, observedRows=len(observed), expectedRows=len(expected), missingRows=len(missing),
                          warmupMissingRows=sum(d < '2022-12-30' for d in missing), problems=len(problems))
            detail.append({'code': code, 'exchange': stock['exchange'], 'rows': len(observed), 'expected': len(expected),
                           'missingDates': missing, 'problems': len(problems)})
            if (index+1) % 250 == 0 or index+1 == len(stocks):
                connection.commit()
                value = {'phase': 'raw_inventory', 'processed': index+1, 'total': len(stocks), 'counts': dict(counts)}
                atomic(WORK/'progress.json', value)
                print(json.dumps(value, ensure_ascii=True), flush=True)
        connection.commit()
        if connection.execute('PRAGMA quick_check').fetchone()[0] != 'ok':
            raise ValueError('价格工作库完整性检查失败')
    finally:
        connection.close()
    temporary.replace(destination)
    report = {'schema': 'annual-completion-raw-inventory.v1', 'checkedAt': datetime.now(timezone.utc).isoformat(),
              'range': {'start': days[0], 'end': days[-1]}, 'counts': dict(counts), 'stocks': detail,
              'database': str(destination.relative_to(ROOT)).replace('\\', '/'), 'databaseKind': 'mutable_working_prices_not_snapshot'}
    atomic(WORK/'raw-inventory.json', report)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--inspect', action='store_true')
    args = parser.parse_args()
    inspect_sources() if args.inspect else inventory()
