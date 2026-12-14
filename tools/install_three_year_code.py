"""三年回测代码包的离线检查、事务式安装和回滚。Python 3.10+，不更新 Git 或重启服务。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tempfile
from contextlib import contextmanager
from dataclasses import dataclass


PLATFORM = 'platform/quant-factor-platform/'
CONFIG = {
    'data/strategy-definitions.json', 'data/position-stress-selection-config.json',
    'package.json', 'backtest/ohlcv-strategies.json', 'backtest/python-strategy-bundle.schema.json',
}
CODE = {'.py', '.js', '.cjs', '.mjs'}
BINARY = {'.png', '.jpg', '.jpeg', '.ico', '.webp', '.woff', '.woff2'}
STATIC = {'.css', '.html', '.svg'} | BINARY
PRIVATE = re.compile(r'(^|[._-])(env|credentials?|tokens?|passwords?|secrets?|private|id_rsa|api[_-]?keys?)([._-]|$)', re.I)
SHA = re.compile('[0-9a-f]{64}')


def require(condition, message):
    if not condition:
        raise ValueError(message)


def allowed(name):
    parts = name.split('/')
    if any(not re.fullmatch(r'[\w-][\w.-]*', part) or part.endswith('.') or PRIVATE.search(part)
           or part.lower() in {'node_modules', '__pycache__', 'backups', 'logs', 'outputs'} for part in parts):
        return False
    ext = Path(name).suffix
    if name == 'skills/mquant-quant-engineer-v0/SKILL.md':
        return True
    if parts[0] == 'docs':
        return len(parts) == 2 and ext == '.md'
    if parts[0] == 'tools':
        return len(parts) >= 2 and ext in CODE and 'data' not in parts
    if not name.startswith(PLATFORM):
        return False
    if name[len(PLATFORM):] in CONFIG:
        return True
    if 'data' in parts or 'config' in parts:
        return False
    return ext in CODE or ext in STATIC and (len(parts) == 3 or 'assets' in parts)


def guard(path):
    """在原路径上逐层检查，不能先 resolve 后再检查软链接。"""
    for part in (*reversed(path.parents), path):
        require(part.name != '..', f'目录不能含上级跳转 {part}')
        try:
            info = part.lstat()
        except FileNotFoundError:
            continue
        require(not stat.S_ISLNK(info.st_mode) and not getattr(info, 'st_file_attributes', 0) & 1024,
                f'拒绝链接或目录联接 {part}')
        if part != path:
            require(stat.S_ISDIR(info.st_mode), f'路径父级必须是目录 {part}')
    return path


def unique(items):
    result = {}
    for name, value in items:
        require(name not in result, f'清单中有重复键 {name}')
        result[name] = value
    return result


def digest(data):
    return hashlib.sha256(data).hexdigest()


def normalized(data, name):
    return digest(data if Path(name).suffix in BINARY else data.replace(b'\r\n', b'\n'))


@dataclass(frozen=True)
class File:
    data: bytes
    mode: int


def read(path, optional=False):
    guard(path)
    try:
        st = path.lstat()
    except FileNotFoundError:
        if optional:
            return None
        raise
    require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1, f'只接受普通非链接文件 {path}')
    with path.open('rb') as stream:
        require(os.path.samestat(os.fstat(stream.fileno()), st), f'读取期间文件已切换 {path}')
        data = stream.read()
    require(not st.st_mode & (stat.S_ISUID | stat.S_ISGID), f'拒绝特殊权限文件 {path}')
    return File(data, stat.S_IMODE(st.st_mode))


def manifest(package):
    raw = read(package / 'code-manifest.json').data
    data = json.loads(raw.decode('utf-8-sig'), object_pairs_hook=unique)
    require(isinstance(data, dict) and data.get('schema') == 'mquant-code-release.v1', '代码清单版本无效')
    files = data.get('files')
    require(isinstance(files, dict) and files, '代码清单为空')
    seen = set()
    for name, entry in files.items():
        require(allowed(name) and name.casefold() not in seen, f'代码路径被拒绝或重复 {name}')
        seen.add(name.casefold())
        require(isinstance(entry, dict) and isinstance(entry.get('sha256'), str) and SHA.fullmatch(entry['sha256']),
                f'目标指纹无效 {name}')
        origins = entry.get('from')
        require(isinstance(origins, list) and origins and
                all(v is None or isinstance(v, str) and SHA.fullmatch(v) for v in origins),
                f'原文件允许指纹无效 {name}')
    return files, digest(raw)


def plan_install(root, package, files):
    changes = {}
    conflicts = []
    for name, entry in files.items():
        source = read(package / 'code' / name)
        require(normalized(source.data, name) == entry['sha256'], f'包内文件指纹错误 {name}')
        current = read(root / name, optional=True)
        prior = normalized(current.data, name) if current else None
        if prior == entry['sha256']:
            continue
        if prior not in entry['from']:
            conflicts.append(name + ('（原件缺失）' if prior is None else '（本地版本未登记）'))
            continue
        mode = current.mode if current else (0o644 if os.name == 'posix' else 0o666)
        changes[name] = current, File(source.data, mode)
    require(not conflicts, '检测到目标冲突，未覆盖任何文件\n' + '\n'.join(conflicts))
    return changes


def exclusive_write(path, data):
    guard(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('xb') as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


def save_backup(root, backup, identity, changes):
    guard(backup).mkdir(mode=0o700)
    entries = {}
    for name, (old, new) in changes.items():
        if old:
            exclusive_write(backup / 'originals' / name, old.data)
        entries[name] = {'original': digest(old.data) if old else None,
                         'installed': digest(new.data), 'mode': new.mode}
    index = {'schema': 'mquant-code-backup.v1', 'root': str(root), 'manifest': identity, 'files': entries}
    exclusive_write(backup / 'backup.json', json.dumps(index, ensure_ascii=False, indent=2).encode('utf-8'))


def plan_rollback(root, backup, files, identity):
    index = json.loads(read(backup / 'backup.json').data, object_pairs_hook=unique)
    require(isinstance(index, dict) and index.get('schema') == 'mquant-code-backup.v1'
            and index.get('root') == str(root) and index.get('manifest') == identity,
            '备份与目标目录或安装清单不匹配')
    changes = {}
    entries = index.get('files')
    require(isinstance(entries, dict) and entries, '备份索引为空')
    for name, row in entries.items():
        require(name in files and isinstance(row, dict), f'备份含未知文件 {name}')
        mode = row['mode']
        require(type(mode) is int and 0 <= mode <= 0o777, f'备份权限无效 {name}')
        old = None
        if row['original'] is not None:
            old = File(read(backup / 'originals' / name).data, mode)
            require(digest(old.data) == row['original'], f'备份文件损坏 {name}')
        prior = normalized(old.data, name) if old else None
        require(prior in files[name]['from'], f'原件与清单不符 {name}')
        current = read(root / name, optional=True)
        if current == old:
            continue
        require(current is not None and current.mode == mode and digest(current.data) == row['installed']
                and normalized(current.data, name) == files[name]['sha256'], f'安装后文件已改动，拒绝回滚 {name}')
        changes[name] = current, old
    return changes


def replace(path, expected, wanted):
    guard(path)
    if wanted is None:
        require(read(path, optional=True) == expected, f'文件发生并发修改 {path}')
        path.unlink()
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    guard(path)
    fd, tmp = tempfile.mkstemp(prefix='.mquant-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(wanted.data)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(tmp, wanted.mode)
        require(read(path, optional=True) == expected, f'文件发生并发修改 {path}')
        if expected is None:
            os.link(tmp, path)  # 文件若被其他进程抢先创建，不能覆盖。
        else:
            os.replace(tmp, path)
    finally:
        Path(tmp).unlink(missing_ok=True)


def commit(root, changes):
    done = []
    try:
        for name, (old, new) in changes.items():
            replace(root / name, old, new)
            done.append(name)
        for name, (_, new) in changes.items():
            require(read(root / name, optional=True) == new, f'写后核验失败 {name}')
    except BaseException as error:
        failed = []
        for name in reversed(done):
            old, new = changes[name]
            try:
                replace(root / name, new, old)
            except (OSError, ValueError) as exc:
                failed.append(str(exc))
        if failed:
            raise ValueError('恢复时检测到冲突，请保留备份并核查\n' + '\n'.join(failed)) from error
        raise ValueError(f'写入失败，已恢复本次改动。{error}') from error


@contextmanager
def locked(root):
    if os.name == 'posix':
        import fcntl
        fd = os.open(root, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise ValueError('同一项目已有安装或回滚任务运行') from exc
            yield
        finally:
            os.close(fd)
    else:
        lock = root / '.mquant-install.lock'
        stream = lock.open('xb')
        try:
            yield
        finally:
            stream.close()
            lock.unlink()


def execute(action, root, package, backup=None):
    require(action in ('check', 'apply', 'rollback'), '不支持的操作')
    root, package = [guard(Path(p).absolute()) for p in (root, package)]
    require(root.is_dir() and package.is_dir(), '项目和解压包必须是现有目录')
    require(action == 'check' or backup, '安装和回滚需要指定 --backup')
    backup = guard(Path(backup).absolute()) if backup else None
    dirs = [root, package] + ([backup] if backup else [])
    for i, path in enumerate(dirs):
        for other in dirs[:i]:
            require(not path.is_relative_to(other) and not other.is_relative_to(path),
                    '项目、解压包和备份目录必须相互独立')
    files, identity = manifest(package)
    if action == 'check':
        return len(files), len(plan_install(root, package, files))
    with locked(root):
        if action == 'rollback':
            changes = plan_rollback(root, backup, files, identity)
        else:
            changes = plan_install(root, package, files)
            if changes:
                require(not backup.exists(), f'请指定尚不存在的新备份目录 {backup}')
                save_backup(root, backup, identity, changes)
        commit(root, changes)
        return len(files), len(changes)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('check', 'apply', 'rollback'))
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--package', type=Path, required=True)
    parser.add_argument('--backup', type=Path)
    args = parser.parse_args()
    try:
        total, changed = execute(args.action, args.root, args.package, args.backup)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        parser.exit(1, f'代码操作未完成。{exc}\n')
    label = {'check': '检查通过，待更新', 'apply': '安装完成，更新', 'rollback': '回滚完成，恢复'}[args.action]
    print(f'清单共 {total} 个文件。{label} {changed} 个文件。未重启服务。')
    if args.action == 'apply' and changed:
        print(f'原始文件备份在 {args.backup}')


if __name__ == '__main__':
    main()
