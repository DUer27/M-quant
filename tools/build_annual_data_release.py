"""将已冻结年度SQLite压缩分卷，为GitHub Release生成校验清单。"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile

from install_annual_backtest_data import CHUNK, REPOSITORY, SCHEMA, digest, emit, read_json, validate_descriptor, write_json

ROOT = Path(__file__).resolve().parents[1]


class SplitWriter:
    def __init__(self, folder, part_bytes):
        self.folder, self.part_bytes = folder, part_bytes
        self.output, self.checksum, self.size = None, None, 0
        self.parts = []

    def write(self, block):
        length = len(block)
        while block:
            if self.output is None:
                name = f'mquant-annual-2023-2025.sqlite.gz.part{len(self.parts) + 1:03d}'
                self.output = (self.folder / name).open('xb')
                self.checksum, self.size = hashlib.sha256(), 0
            count = min(len(block), self.part_bytes - self.size)
            current, block = block[:count], block[count:]
            self.output.write(current)
            self.checksum.update(current)
            self.size += count
            if self.size == self.part_bytes:
                self.finish_part()
        return length

    def flush(self):
        if self.output:
            self.output.flush()

    def finish_part(self):
        if self.output:
            name = Path(self.output.name).name
            self.output.close()
            self.parts.append({'index': len(self.parts) + 1, 'name': name, 'bytes': self.size, 'sha256': self.checksum.hexdigest()})
            emit('part_built', **self.parts[-1])
            self.output = None


def build(project_root, output_root, *, part_bytes=1_000_000_000, level=3):
    if not 1 <= part_bytes <= 1_000_000_000:
        raise ValueError('分卷大小须在1至1,000,000,000字节之间')
    source = Path(project_root) / 'outputs/long-backtest'
    snapshot = read_json(source / 'latest-snapshot.json')
    identity = snapshot['snapshotId']
    folder = source / 'snapshots' / identity
    database = folder / 'data.sqlite'
    if read_json(folder / 'manifest.json') != snapshot or snapshot.get('sha256') != identity:
        raise ValueError('源快照与配套清单不一致')
    for suffix in ('-wal', '-journal'):
        sidecar = Path(str(database) + suffix)
        if sidecar.exists() and sidecar.stat().st_size:
            raise ValueError('源数据库存在未冻结的日志，停止打包')
    tag = 'annual-data-2023-2025-' + identity[:12]
    output_root = Path(output_root).resolve()
    output_root.mkdir(parents=True, exist_ok=True)
    destination = output_root / tag
    if destination.exists():
        raise ValueError('输出版本已经存在，拒绝覆盖：' + str(destination))
    output = Path(tempfile.mkdtemp(prefix=tag + '.building-', dir=output_root))
    before = database.stat()
    splitter = SplitWriter(output, part_bytes)
    checksum = hashlib.sha256()
    total = reported = 0
    try:
        with database.open('rb') as stream, gzip.GzipFile(filename='', mode='wb', fileobj=splitter, compresslevel=level, mtime=0) as archive:
            for block in iter(lambda: stream.read(4 * CHUNK), b''):
                checksum.update(block)
                archive.write(block)
                total += len(block)
                if total - reported >= 256 * CHUNK:
                    emit('compressing', bytes=total, total=before.st_size)
                    reported = total
    finally:
        splitter.finish_part()
    after = database.stat()
    if (checksum.hexdigest() != identity or total != before.st_size or before.st_size != after.st_size
            or before.st_mtime_ns != after.st_mtime_ns or read_json(source / 'latest-snapshot.json') != snapshot):
        raise ValueError('源数据库校验不符或打包期间发生变化，不发布数据包')
    descriptor = {'schema': SCHEMA, 'repository': REPOSITORY, 'releaseTag': tag, 'period': {'start': '2023-01-01', 'end': '2025-12-31'},
                  'compression': 'gzip', 'databaseBytes': total, 'snapshot': snapshot, 'parts': splitter.parts,
                  'installation': 'python3 tools/install_annual_backtest_data.py --project-root /opt/m-quant',
                  'scope': '年度核心量价策略的冻结输入，不包含账户、API密钥或工程师上传资料；完整回测仍由执行器核验。'}
    validate_descriptor(descriptor)
    write_json(output / 'annual-data-release.json', descriptor)
    shutil.copyfile(ROOT / 'tools/install_annual_backtest_data.py', output / 'install_annual_backtest_data.py')
    write_json(output / 'snapshot-manifest.json', snapshot)
    (output / 'INSTALL.md').write_text(
        '# 2023—2025 全A年度回测数据\n\n'
        '服务器更新仓库代码后，在项目根目录执行：\n\n'
        '```bash\npython3 tools/install_annual_backtest_data.py --project-root /opt/m-quant\n```\n\n'
        '支持分卷断点续传，校验分卷与解压后数据库SHA-256、SQLite完整性后原子启用快照。'
        '已有正确数据库会复用，已有错误同名数据库不会被覆盖；原清单切换前保留备份。\n\n'
        '也可下载本Release的安装脚本和annual-data-release.json到同一目录，执行：\n\n'
        '```bash\npython3 install_annual_backtest_data.py --project-root /opt/m-quant --manifest annual-data-release.json\n```\n\n'
        '默认保留已下载分卷以便恢复；磁盘需容纳压缩分卷、约5.16GB数据库及少量校验空间。'
        '安装不自动重启服务，不自动运行回测。完成后刷新网页年度数据状态。\n\n'
        '数据分发完整性不等于策略有效性；其他策略仍需对应输入与执行适配。\n', encoding='utf-8')
    files = sorted(p for p in output.iterdir() if p.is_file())
    (output / 'SHA256SUMS').write_text(''.join(f'{digest(p)}  {p.name}\n' for p in files), encoding='utf-8')
    os.replace(output, destination)
    emit('build_completed', directory=str(destination), releaseTag=tag, databaseBytes=total,
         compressedBytes=sum(p['bytes'] for p in splitter.parts), parts=len(splitter.parts))
    return destination


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project-root', type=Path, default=ROOT)
    parser.add_argument('--output-root', type=Path, default=ROOT / 'outputs/release-bundles')
    parser.add_argument('--part-bytes', type=int, default=1_000_000_000)
    args = parser.parse_args()
    build(args.project_root, args.output_root, part_bytes=args.part_bytes)
