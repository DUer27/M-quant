"""Build a metadata-only, transactional catalog of project data."""
import argparse
import json
import os
import re
import sqlite3
import stat
import time
from pathlib import Path

TYPES = {'bars':'K线行情','quotes':'分钟与报价','finance':'财报与基本面','reference':'证券与指数',
         'factor':'因子与资金流','strategy':'策略与研究','backtest':'回测与压力测试','archive':'归档与核验','other':'待分类'}
SKIP = re.compile(r'^(?:\.|~|__|node_modules$|venv$|tests?$|coverage$|dist$|build$|qa(?:-|$)|logs?$|temp$|tmp$|'
                  r'config$|credentials?|auth(?:[._-]|$)|secrets?|sessions?(?:[._-]|$)|access[_-]?tokens?|passwords?|cookies?|'
                  r'paper-(?:ai|desk|strategy|portfolio|simulation|intraday|bridge|integration|real-feed|replay|collection-link)$|'
                  r'order-|portfolio-instructions$|accounts?$|ledgers?$|service$|requests$|scheduler-runs$|jobs$|working$|building$|'
                  r'backups?$|savepoints$|candidate$|staging$|warehouse-index$|daily-warehouse$|_docs$|docs$|skills$)',re.I)
FORMATS = {'csv','tsv','json','jsonl','ndjson','sqlite','sqlite3','db','parquet','feather','arrow',
           'xlsx','xls','xlsm','orc','h5','hdf5','pkl','pickle','npy','npz','zip','gz','zst','day','lc1','lc5','xbrl','xml','pdf','dat'}
PRIVATE = re.compile(r'(?:^|[._-])(?:private|tokens?|secrets?|key|credentials?|passwd|password|auth|account|ledger|orders?|automation|session|cookies?|config|settings|lock|tmp|temp|part|partial)(?:[._-]|$)',re.I)
RULES = [
 ('finance',r'财报|财务|年报|季报|资产负债|现金流|利润表|业绩(预告|快报)|financial|fundamental|balance[_-]?sheet|income[_-]?statement|cash[_-]?flow|annual[_-]?report|fina_indicator|\.xbrl$'),
 ('archive',r'/evidence/|/audit[s]?/|验收|completion_audit|market-center-acceptance|/history-preparation/|/history-archive/|/history-field-completion/|/data-bundles/|/daily-bundle/|/daily-gap-review/|/daily-field-supplement/|/history-catalog/'),
 ('quotes',r'分钟|分时|报价|intraday|minute|tick[s_-]|quote|/market-center/|\.lc[15]$'),
 ('reference',r'成分|股票池|基准|交易日历|指数|证券目录|library-capacity-expansion|calendar|benchmark|constituent|stock-library|corporate.action|/symbols/|_pool\.csv|/members/|/pool-config-snapshots/'),
 ('backtest',r'回测|压测|backtest|position-stress|/runs/|/performance/'),
 ('factor',r'因子|资金流|factor|indicators|capital.flow|money.flow|northbound|exposure'),
 ('bars',r'日线|日[ＫK]|[ＫK]线|kline|qfq|hfq|ohlcv|/bars/|unified-history|/paper-universe/|/paper-market/|after-hours|daily|/a-share-|/tdx-history/|/sina-combined/|/live-market-data/(cache|providers)/|/a_share_daily/|\.day$'),
 ('strategy',r'研究|策略|paper-screen-sync|paper-market-screen|strateg|research|return-mapping|paper-watch|/signals/|/joinquant/')]
RULES = [(k,re.compile(v,re.I)) for k,v in RULES]

def classify(rel):
    for kind,pattern in RULES:
        if pattern.search('/'+rel):
            return kind
    return 'other'

def group(rel):
    parts=rel.split('/')[:-1]
    if parts[:2]==['outputs','live-market-data']: depth=3
    elif parts[:2]==['outputs','sources']: depth=4
    elif parts[:2]==['platform','quant-factor-platform']: depth=4
    elif parts[:1]==['outputs']: depth=3
    else: depth=2
    return '/'.join(parts[:depth]) or '.'

def walk(root,stats):
    todo=[(root,'')]
    while todo:
        base,prefix=todo.pop()
        with os.scandir(base) as items:
            for it in items:
                name=it.name
                if SKIP.match(name) or it.is_symlink(): continue
                rel=prefix+name
                try:
                    if it.is_dir(follow_symlinks=False):
                        if getattr(os.path,'isjunction',lambda p:False)(it.path): continue
                        if os.name=='nt' and it.stat(follow_symlinks=False).st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT: continue
                        todo.append((it.path,rel+'/'))
                        continue
                    ext=name.lower().rsplit('.',1)[-1]
                    if ext not in FORMATS or PRIVATE.search(name) or name.lower() in ('package.json','package-lock.json','tsconfig.json'): continue
                    if not it.is_file(follow_symlinks=False): continue
                    s=it.stat(follow_symlinks=False)
                    if getattr(s,'st_file_attributes',0) & stat.FILE_ATTRIBUTE_REPARSE_POINT: continue
                except FileNotFoundError:
                    stats['vanished']+=1
                    continue
                yield rel,group(rel),classify(rel),ext,s.st_size,s.st_mtime_ns//1000000
                stats['files']+=1
                if stats['files']%25000==0: print(json.dumps(stats),flush=True)

def database(root):
    return root/'outputs/live-market-data/warehouse-index/catalog.sqlite'

def scan(root):
    db=database(root)
    db.parent.mkdir(parents=True,exist_ok=True)
    stats={'files':0,'vanished':0}
    started=time.time()
    con=sqlite3.connect(db,timeout=1)
    try:
        con.executescript("""
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY,folder TEXT,kind TEXT,ext TEXT,bytes INTEGER,mtime INTEGER,
          seen INTEGER,first INTEGER,changed INTEGER,missing INTEGER);
        CREATE TABLE IF NOT EXISTS scans(id INTEGER PRIMARY KEY,at INTEGER,duration INTEGER,added INTEGER,updated INTEGER,
          lost INTEGER,restored INTEGER,vanished INTEGER);
        CREATE TABLE IF NOT EXISTS labels(folder TEXT,kind TEXT,assigned TEXT,PRIMARY KEY(folder,kind));
        CREATE TEMP TABLE incoming(path TEXT PRIMARY KEY,folder TEXT,kind TEXT,ext TEXT,bytes INTEGER,mtime INTEGER) WITHOUT ROWID;
        """)
        con.execute('BEGIN IMMEDIATE')
        con.executemany('INSERT INTO incoming VALUES(?,?,?,?,?,?)',walk(root,stats))
        ix=con.execute('SELECT COALESCE(MAX(id),0)+1 FROM scans').fetchone()[0]
        restored=con.execute('SELECT COUNT(*) FROM files JOIN incoming USING(path) WHERE missing IS NOT NULL').fetchone()[0]
        con.execute("""INSERT INTO files SELECT *,?,?,?,NULL FROM incoming WHERE true
          ON CONFLICT(path) DO UPDATE SET folder=excluded.folder,kind=excluded.kind,ext=excluded.ext,
          bytes=excluded.bytes,mtime=excluded.mtime,changed=excluded.changed,seen=excluded.seen,missing=NULL
          WHERE files.bytes<>excluded.bytes OR files.mtime<>excluded.mtime OR files.kind<>excluded.kind
          OR files.folder<>excluded.folder OR files.missing IS NOT NULL""",(ix,ix,ix))
        lost=con.execute("""UPDATE files SET missing=? WHERE missing IS NULL
          AND NOT EXISTS(SELECT 1 FROM incoming i WHERE i.path=files.path)""",(ix,)).rowcount
        added,updated=con.execute('SELECT COUNT(*),COALESCE(SUM(first<>?),0) FROM files WHERE changed=?',(ix,ix)).fetchone()
        con.execute('INSERT INTO scans VALUES(?,?,?,?,?,?,?,?)',(ix,int(time.time()*1000),round((time.time()-started)*1000),
                    added-updated,updated-restored,lost,restored,stats['vanished']))
        con.commit()
        print(json.dumps(dict(stats,completed=ix)),flush=True)
    finally:
        con.close()

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('project')
    scan(Path(parser.parse_args().project).resolve(strict=True))
