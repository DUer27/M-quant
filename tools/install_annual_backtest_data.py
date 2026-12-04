"""下载、校验并原子启用年度回测快照；只使用Python标准库。"""
from __future__ import annotations

import argparse
from contextlib import closing, contextmanager
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import sys
import time
import urllib.error
import urllib.request
from uuid import uuid4

SCHEMA = 'mquant-annual-release.v1'
REPOSITORY = 'DUer27/M-quant'
CHUNK = 1024 * 1024


def emit(phase, **values):
    print(json.dumps({'phase': phase, **values}, ensure_ascii=False), flush=True)


def digest(path):
    value = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(CHUNK), b''):
            value.update(block)
    return value.hexdigest()


def read_json(path):
    return json.loads(Path(path).read_text(encoding='utf-8-sig'))


def write_json(path, value):
    path = Path(path)
    temporary = path.with_name(path.name + '.' + uuid4().hex + '.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    temporary.chmod(0o644)
    temporary.replace(path)


def validate_descriptor(value):
    if not isinstance(value, dict) or value.get('schema') != SCHEMA:
        raise ValueError('不支持的数据包清单结构')
    if value.get('repository') != REPOSITORY or not re.fullmatch(r'[A-Za-z0-9._-]+', value.get('releaseTag', '')):
        raise ValueError('数据包仓库或发布版本无效')
    snapshot = value.get('snapshot', {})
    if not isinstance(snapshot, dict):
        raise ValueError('年度快照清单必须是对象')
    identity = snapshot.get('snapshotId', '')
    if (not re.fullmatch(r'[a-f0-9]{64}', identity) or snapshot.get('sha256') != identity
            or snapshot.get('file') != 'data.sqlite' or value.get('compression') != 'gzip'):
        raise ValueError('年度快照身份或压缩格式无效')
    if type(value.get('databaseBytes')) is not int or value['databaseBytes'] <= 0:
        raise ValueError('数据库大小无效')
    parts = value.get('parts')
    if not isinstance(parts, list) or not parts:
        raise ValueError('缺少数据分卷')
    names = set()
    for index, part in enumerate(parts, 1):
        if (not isinstance(part, dict) or part.get('index') != index
                or not re.fullmatch(r'[A-Za-z0-9._-]+\.part[0-9]{3,}', part.get('name', ''))
                or part['name'] in names or not re.fullmatch(r'[a-f0-9]{64}', part.get('sha256', ''))
                or type(part.get('bytes')) is not int or not 0 < part['bytes'] <= 1_000_000_000):
            raise ValueError('分卷编号、名称、大小或校验值无效')
        names.add(part['name'])
    return value


def asset_url(descriptor, filename):
    return f"https://github.com/{REPOSITORY}/releases/download/{descriptor['releaseTag']}/{filename}"


def download_part(url, destination, size, checksum, *, opener=urllib.request.urlopen, attempts=3):
    """已有完整文件复用，部分文件续传；服务端忽略Range时安全重下。"""
    destination = Path(destination)
    partial = destination.with_name(destination.name + '.partial')
    for candidate in (destination, partial):
        if candidate.is_symlink():
            raise ValueError('下载缓存不能使用符号链接')
    if destination.exists():
        if destination.stat().st_size == size and digest(destination) == checksum:
            return destination
        destination.rename(destination.with_name(destination.name + '.bad-' + uuid4().hex))
    last = None
    for attempt in range(attempts):
        try:
            offset = partial.stat().st_size if partial.exists() else 0
            if offset > size:
                partial.unlink()
                offset = 0
            if offset < size:
                headers = {'User-Agent': 'M-quant-annual-data-installer', 'Accept-Encoding': 'identity'}
                if offset:
                    headers['Range'] = f'bytes={offset}-'
                with opener(urllib.request.Request(url, headers=headers), timeout=60) as response:
                    status = response.status
                    if offset and status == 206:
                        content_range = response.headers.get('Content-Range', '')
                        if not content_range.startswith(f'bytes {offset}-'):
                            raise ValueError('服务端续传位置不匹配')
                    elif status == 200:
                        offset = 0
                    else:
                        raise ValueError(f'下载响应无效：HTTP {status}')
                    with partial.open('ab' if offset else 'wb') as output:
                        processed = offset
                        reported = processed
                        for block in iter(lambda: response.read(CHUNK), b''):
                            processed += len(block)
                            if processed > size:
                                raise ValueError('下载内容超过清单大小')
                            output.write(block)
                            if processed - reported >= 64 * CHUNK:
                                emit('downloading', file=destination.name, bytes=processed, total=size)
                                reported = processed
            if not partial.exists() or partial.stat().st_size != size:
                raise OSError('分卷下载不完整，保留断点以便重试')
            if digest(partial) != checksum:
                partial.unlink()
                raise ValueError('分卷SHA-256不匹配，已丢弃损坏缓存')
            partial.replace(destination)
            emit('downloaded', file=destination.name, bytes=size)
            return destination
        except (OSError, ValueError, urllib.error.URLError) as error:
            last = error
            if attempt + 1 < attempts:
                time.sleep(min(attempt + 1, 3))
    raise RuntimeError(f'下载失败 {destination.name}：{last}') from last


class JoinedParts(io.RawIOBase):
    def __init__(self, paths):
        super().__init__()
        self.paths = iter(paths)
        self.current = None

    def readable(self):
        return True

    def readinto(self, buffer):
        while True:
            if self.current is None:
                path = next(self.paths, None)
                if path is None:
                    return 0
                self.current = Path(path).open('rb')
            length = self.current.readinto(buffer)
            if length:
                return length
            self.current.close()
            self.current = None

    def close(self):
        if self.current:
            self.current.close()
        super().close()


@contextmanager
def install_lock(root):
    path = root / '.annual-data-install.lock'
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError as error:
        raise RuntimeError('已有数据安装任务，或上次被强制终止；请确认任务结束后再处理安装锁') from error
    try:
        os.write(descriptor, json.dumps({'pid': os.getpid(), 'createdAt': datetime.now(timezone.utc).isoformat()}).encode())
        os.close(descriptor)
        descriptor = None
        yield
    finally:
        if descriptor is not None:
            os.close(descriptor)
        path.unlink(missing_ok=True)


def check_database(file):
    with closing(sqlite3.connect(Path(file).resolve().as_uri() + '?mode=ro', uri=True)) as connection:
        if connection.execute('PRAGMA quick_check').fetchone()[0] != 'ok':
            raise ValueError('SQLite完整性检查失败')
        row = connection.execute("SELECT value FROM meta WHERE key='schema'").fetchone()
        if not row or json.loads(row[0]) != 'mquant-long-snapshot.v1':
            raise ValueError('不是年度回测引擎支持的数据库')


def install(descriptor, project_root, *, from_dir=None, cache_dir=None, workers=4):
    descriptor = validate_descriptor(descriptor)
    root = Path(project_root).resolve() / 'outputs/long-backtest'
    root.mkdir(parents=True, exist_ok=True)
    identity = descriptor['snapshot']['snapshotId']
    folder = root / 'snapshots' / identity
    if folder.is_symlink():
        raise ValueError('快照目录不能使用符号链接')
    folder.mkdir(parents=True, exist_ok=True)
    database = folder / 'data.sqlite'
    if database.is_symlink():
        raise ValueError('快照数据库不能使用符号链接')
    with install_lock(root):
        present = database.exists()
        if present:
            if database.stat().st_size != descriptor['databaseBytes'] or digest(database) != identity:
                raise ValueError('目标已有同名但校验不符的数据库，拒绝覆盖')
            emit('database_present', snapshotId=identity)
        else:
            cache = Path(from_dir).resolve() if from_dir else Path(cache_dir or root / 'downloads' / descriptor['releaseTag'])
            cache.mkdir(parents=True, exist_ok=True)
            remaining = descriptor['databaseBytes'] + (0 if from_dir else sum(p['bytes'] for p in descriptor['parts']))
            if shutil.disk_usage(root).free < remaining + 64 * CHUNK:
                raise ValueError(f'可用磁盘空间不足，至少还需约{remaining + 64 * CHUNK}字节')
            def prepare_part(part):
                file = cache / part['name']
                if from_dir:
                    if file.is_symlink() or not file.is_file() or file.stat().st_size != part['bytes'] or digest(file) != part['sha256']:
                        raise ValueError(f'离线分卷缺失或SHA-256不符：{part["name"]}')
                else:
                    download_part(asset_url(descriptor, part['name']), file, part['bytes'], part['sha256'])
                return file
            if not 1 <= workers <= 16:
                raise ValueError('下载并发数须为1至16')
            with ThreadPoolExecutor(max_workers=1 if from_dir else workers) as pool:
                paths = list(pool.map(prepare_part, descriptor['parts']))
            temporary = folder / ('.data.sqlite.' + uuid4().hex + '.installing')
            try:
                value = hashlib.sha256()
                total = 0
                reported = 0
                with io.BufferedReader(JoinedParts(paths)) as joined, gzip.GzipFile(fileobj=joined, mode='rb') as archive, temporary.open('xb') as output:
                    for block in iter(lambda: archive.read(CHUNK), b''):
                        total += len(block)
                        if total > descriptor['databaseBytes']:
                            raise ValueError('解压内容超过声明的数据库大小')
                        output.write(block)
                        value.update(block)
                        if total - reported >= 256 * CHUNK:
                            emit('extracting', bytes=total, total=descriptor['databaseBytes'])
                            reported = total
                    output.flush()
                    os.fsync(output.fileno())
                if total != descriptor['databaseBytes'] or value.hexdigest() != identity:
                    raise ValueError('解压后的数据库大小或SHA-256不匹配')
                check_database(temporary)
                # 硬链接发布不会覆盖并发出现的目标，临时文件与目标位于同一文件系统。
                os.link(temporary, database)
                database.chmod(0o644)
            finally:
                temporary.unlink(missing_ok=True)
        snapshot = descriptor['snapshot']
        manifest_file = folder / 'manifest.json'
        if manifest_file.exists() and read_json(manifest_file) != snapshot:
            raise ValueError('已有快照清单不同，保留原文件并停止启用')
        if not manifest_file.exists():
            write_json(manifest_file, snapshot)
        latest = root / 'latest-snapshot.json'
        changed = not latest.exists() or read_json(latest) != snapshot
        if changed:
            if latest.exists():
                backup = root / 'manifest-history'
                backup.mkdir(exist_ok=True)
                shutil.copyfile(latest, backup / (datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-' + uuid4().hex + '.json'))
            write_json(latest, snapshot)
        report = {'status': 'installed' if not present else 'already_present', 'snapshotId': identity,
                  'database': str(database), 'databaseBytes': descriptor['databaseBytes'], 'manifestUpdated': changed,
                  'scope': '2023—2025年度核心量价输入；其他策略仍需各自执行适配和数据检查'}
        emit('completed', **report)
        return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project-root', type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument('--manifest', type=Path)
    parser.add_argument('--from-dir', type=Path, help='使用已下载的分卷离线安装')
    parser.add_argument('--cache-dir', type=Path)
    parser.add_argument('--workers', type=int, choices=range(1, 17), default=4, help='下载并发数，默认4')
    args = parser.parse_args()
    manifest = args.manifest or args.project_root / 'data-bundles/annual-data-release.json'
    install(read_json(manifest), args.project_root, from_dir=args.from_dir, cache_dir=args.cache_dir, workers=args.workers)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, RuntimeError, sqlite3.Error, EOFError) as error:
        emit('failed', error=str(error))
        raise SystemExit(1)
