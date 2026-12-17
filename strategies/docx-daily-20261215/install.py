"""仅供独立增量包使用。在已安装 M-quant 的项目根目录执行。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile

PACKAGE = Path(__file__).resolve().parent
ROOT = Path.cwd()
PLATFORM = ROOT / 'platform/quant-factor-platform'
ENGINE = PLATFORM / 'backtest/python-engine.mjs'
DB = PLATFORM / 'data/quant-engineer/quant-engineer.sqlite'
OLD = '1b6d3e6082b49d1ecafa2b0ef809d7190852b3f596b2934b3c8d28063382ef9b'
NEW = '141dd64395a9dfb2cc3371acfd387356ec0e53024387eda9353d9603ba63799b'
ANNUAL = '5965519cec9743fd1c922fc96671ad830fb3f881d9b56d1e9c9b9b7823390f09'

def check(condition, message):
    if not condition:
        raise ValueError(message)

def engine_hash(path):
    return hashlib.sha256(path.read_bytes().replace(b'\r\n', b'\n')).hexdigest()

def verify_package():
    required = {'macd_daily.py','daban_daily.py','publish.mjs','python-engine.mjs','install.py','README.md'}
    seen = set()
    for line in (PACKAGE / 'SHA256SUMS').read_text(encoding='utf8').splitlines():
        digest, name = line.split('  ',1)
        check(name in required and name not in seen,'包内清单不匹配')
        check(hashlib.sha256((PACKAGE / name).read_bytes()).hexdigest()==digest, '校验未通过 '+name)
        seen.add(name)
    check(seen==required and engine_hash(PACKAGE/'python-engine.mjs')==NEW,'请使用完整发布包')

def check_target():
    check(ENGINE.is_file() and not ENGINE.is_symlink() and DB.is_file(), '请先在已初始化的 M-quant 项目根目录执行')
    check(sys.version_info >= (3,10), '需要 Python 3.10 或更高版本')
    check(int(subprocess.check_output(['node','-p','process.versions.node.split(".")[0]'],text=True))>=24,
          '请使用 Node.js 24 或更高版本')
    for name in ('quant-engineer-db.mjs','quant-engineer-product.mjs','backtest/python-contract.mjs',
                 'backtest/python-worker.mjs','backtest/python-runtime/mquant_api.py','backtest/python-runtime/session.mjs'):
        check((PLATFORM/name).is_file(),'缺少执行层文件 '+name)
    base = ROOT / 'outputs/long-backtest'
    meta = json.loads((base/'latest-snapshot.json').read_text(encoding='utf-8-sig'))
    check(meta.get('snapshotId')==ANNUAL and meta.get('sha256')==ANNUAL and meta.get('file')=='data.sqlite'
          and (base/'snapshots'/ANNUAL/'data.sqlite').is_file(), '请核对服务器年度库和清单，未改动文件')
    check(engine_hash(ENGINE) in (OLD,NEW),'服务器 Python 引擎有其他改动，已停止，请保留现有版本')
    subprocess.run(['node','--check',str(PACKAGE/'python-engine.mjs')],check=True)
    subprocess.run(['node','--check',str(PACKAGE/'publish.mjs')],check=True)

def update_engine():
    if engine_hash(ENGINE)==NEW:
        print('执行层已支持分组委托，无需替换')
        return
    backup = Path(tempfile.mkdtemp(prefix='mquant-engine-before-',dir=PACKAGE.parent))/'python-engine.mjs'
    shutil.copy2(ENGINE,backup)
    check(engine_hash(backup)==OLD,'执行层在备份时有改动，已停止')
    with tempfile.NamedTemporaryFile(dir=ENGINE.parent,delete=False) as f:
        staged = Path(f.name)
        f.write((PACKAGE/'python-engine.mjs').read_bytes())
    try:
        shutil.copymode(ENGINE,staged)
        check(engine_hash(staged)==NEW and engine_hash(ENGINE)==OLD,'执行层发生变化，已停止')
        os.replace(staged,ENGINE)
    finally:
        staged.unlink(missing_ok=True)
    print('已更新分组委托。原文件保存在',backup)

def publish():
    check(engine_hash(ENGINE)==NEW,'请先用 engine 安装分组委托支持')
    if os.name=='posix':
        check(DB.stat().st_uid==os.geteuid(),'请使用工程师库所属账号执行 publish')
    cmd=['node',str(PACKAGE/'publish.mjs')]
    env={**os.environ,'PYTHON':sys.executable}
    subprocess.run(cmd,env=env,check=True)
    src=sqlite3.connect(DB.resolve().as_uri()+'?mode=ro',uri=True,timeout=5)
    try:
        check(src.execute('PRAGMA quick_check').fetchone()[0]=='ok','工程师库自检未通过')
        folder=Path(tempfile.mkdtemp(prefix='before-daily-',dir=PACKAGE.parent))
        dst=sqlite3.connect(folder/DB.name)
        try:
            src.backup(dst)
            check(dst.execute('PRAGMA quick_check').fetchone()[0]=='ok','备份核对未通过')
        finally:
            dst.close()
        print('本次导入前的私有备份保存在',folder,flush=True)
    finally:
        src.close()
    subprocess.run(cmd+['--publish'],env=env,check=True)
    print('已核对两条日线策略的入池记录。本次未启动回测。')

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('action',choices=['check','engine','publish'])
    args=parser.parse_args()
    try:
        verify_package()
        check_target()
        if args.action=='engine':
            update_engine()
        elif args.action=='publish':
            publish()
        else:
            print('包、项目路径和引擎版本检查通过，未写入。年度数据内容与 Docker 另行核验。')
    except (OSError,ValueError,sqlite3.Error,subprocess.CalledProcessError) as exc:
        sys.exit('操作停止，请核对上方输出。'+str(exc))
