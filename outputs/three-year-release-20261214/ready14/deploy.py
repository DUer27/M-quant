"""本机离线增量安装。服务启停由操作人按说明完成。"""
import argparse, hashlib, json, os, shutil, subprocess, sys
from pathlib import Path
from install_code import execute, normalized, guard

PKG=Path(__file__).resolve().parent
ZIP=PKG/'inputs-14-of-16.zip'
SHA='102d0db7ba3ef92cdc54a2ae157e792f349bdb0cc937903196f752b7192e12fb'
def run(cmd):
    return subprocess.run(cmd, check=True, capture_output=True, encoding='utf8')
def data(action,root):
    cmd=[sys.executable,'-B','-X','utf8',str(PKG/'inputs-transfer.py'),action,'--root',str(root),'--bundle',str(ZIP),'--sha256',SHA,'--allow-partial']
    obj=json.loads(run(cmd).stdout)
    if not obj['verified']: raise ValueError('数据校验失败')
    print('数据校验通过。待补文件',len(obj['toAdd']),'本次新增',obj['installed'],'覆盖',obj['ready'],'/',obj['total'])
    return obj
def info(root):
    path=root/'platform/quant-factor-platform/server.mjs'
    if not path.is_file():raise ValueError('项目目录无效')
    if sys.version_info<(3,10):raise ValueError('需要 Python 3.10 以上')
    run(['node','--input-type=module','-e',"import {DatabaseSync} from 'node:sqlite'; import {parseEnv} from 'node:util'; import {availableParallelism} from 'node:os'; new DatabaseSync(':memory:').close();"])
    changes=[]
    for name,expected in json.loads((PKG/'dependencies.json').read_bytes()).items():
        target=guard(root/name)
        if not target.is_file() or normalized(target.read_bytes(),name)!=expected:changes.append(name)
    if changes:raise ValueError('服务器基础代码与 cf8db51f 不匹配，请核实版本或单独整合。'+str(changes[:8]))
    print('Node、基础依赖及项目目录已核对')
def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['check','install','verify','rollback'])
    parser.add_argument('--root',type=Path,default=Path('/opt/m-quant'))
    parser.add_argument('--backup',type=Path)
    args=parser.parse_args()
    root=guard(args.root.absolute())
    if not root.is_dir():raise ValueError('目标目录不存在')
    if args.action in ('install','rollback') and not args.backup:raise ValueError('请提供 --backup 备份目录')
    if args.action=='rollback':
        print('已核对、回滚的代码文件数',execute('rollback',root,PKG,args.backup))
        return
    info(root)
    count,changed=execute('check',root,PKG,args.backup)
    print('代码清单',count,'待更新',changed)
    report=data('verify',root)
    if args.action=='verify':
        if changed or report['toAdd']:raise ValueError('安装尚未完成')
        print('14 条输入及代码安装校验通过。请用 --ready-14 预检本批。')
        return
    src=json.loads((PKG/'inputs-manifest.json').read_bytes())
    free=shutil.disk_usage(root).free
    if free < (src['transferBytes'] if report['toAdd'] else 0)+512*2**20:
        raise ValueError('安装空间不足，需预留解包空间和 512 MiB 余量')
    if args.action=='check':
        print('预检通过，未安装。正式账户和并发资源仍需另验。')
        return
    if changed and args.backup.exists():raise ValueError('新安装请提供未使用的备份路径')
    if report['toAdd']:data('import',root)
    if data('verify',root)['toAdd']:raise ValueError('安装后仍缺文件')
    print('已核对、安装的代码文件数',execute('apply',root,PKG,args.backup))
    print('输入和代码已准备，服务尚未重启。未提交回测。')
if __name__=='__main__':
    try:main()
    except subprocess.CalledProcessError as exc:
        sys.exit('依赖或数据检查未通过。'+str(exc.stderr or '')[-900:])
    except (KeyError,ValueError,OSError,TypeError) as exc:
        sys.exit('本批部署未完成。'+str(exc))

