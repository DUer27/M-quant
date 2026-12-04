"""通过已有GitHub凭据发布年度数据Release，不将大文件加入Git。"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
from urllib.parse import quote, urlsplit

import requests

from install_annual_backtest_data import CHUNK, REPOSITORY, digest, emit, read_json, validate_descriptor, write_json


def token():
    value = os.environ.get('GH_TOKEN') or os.environ.get('GITHUB_TOKEN')
    if not value:
        environment = dict(os.environ, GIT_TERMINAL_PROMPT='0', GCM_INTERACTIVE='Never')
        result = subprocess.run(['git', 'credential', 'fill'],
                                input=f'protocol=https\nhost=github.com\npath={REPOSITORY}.git\n\n',
                                text=True, capture_output=True, env=environment, timeout=30)
        fields = dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)
        value = fields.get('password')
    if not value:
        raise RuntimeError('没有可用的GitHub发布凭据；请先完成Git登录')
    return value


class ProgressFile:
    def __init__(self, path):
        self.path, self.stream = Path(path), Path(path).open('rb')
        self.size = self.path.stat().st_size
        self.reported = 0

    def __len__(self):
        return self.size

    def tell(self):
        return self.stream.tell()

    def read(self, size=-1):
        block = self.stream.read(size)
        position = self.stream.tell()
        if position - self.reported >= 64 * CHUNK:
            emit('uploading', file=self.path.name, bytes=position, total=self.size)
            self.reported = position
        return block

    def close(self):
        self.stream.close()


def publish(folder, *, finalize=False, target=None, workers=4):
    if not 1 <= workers <= 16:
        raise ValueError('上传并发数须为1至16')
    folder = Path(folder).resolve()
    descriptor = validate_descriptor(read_json(folder / 'annual-data-release.json'))
    names = ['annual-data-release.json', 'snapshot-manifest.json', 'install_annual_backtest_data.py',
             'INSTALL.md', 'SHA256SUMS'] + [p['name'] for p in descriptor['parts']]
    expected = {}
    for line in (folder / 'SHA256SUMS').read_text(encoding='utf-8').splitlines():
        checksum, name = line.split('  ', 1)
        expected[name] = checksum
    for name in names:
        file = folder / name
        if not file.is_file() or (name in expected and digest(file) != expected[name]):
            raise ValueError('发布文件缺失或校验失败：' + name)
    session = requests.Session()
    session.headers.update({'Authorization': 'Bearer ' + token(), 'Accept': 'application/vnd.github+json',
                            'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'M-quant-annual-data-release'})
    base = f'https://api.github.com/repos/{REPOSITORY}'

    def api(method, route, **kwargs):
        response = session.request(method, base + route, timeout=(20, 90), **kwargs)
        if not response.ok:
            try:
                message = response.json().get('message', 'GitHub API请求失败')
            except ValueError:
                message = 'GitHub API请求失败'
            raise RuntimeError(f'GitHub HTTP {response.status_code}：{message}')
        return None if response.status_code == 204 else response.json()

    repository = api('GET', '')
    if not repository.get('permissions', {}).get('push'):
        raise RuntimeError('当前GitHub凭据没有仓库发布权限')
    tag = descriptor['releaseTag']
    releases = api('GET', '/releases?per_page=100')
    release = next((r for r in releases if r['tag_name'] == tag), None)
    body = (f"2023—2025历史全A年度回测输入，{descriptor['snapshot']['counts'].get('securities', 0)}只历史证券。\n\n"
            f"原始SQLite：{descriptor['databaseBytes']:,}字节；压缩分卷：{len(descriptor['parts'])}份。\n\n"
            f"快照SHA-256：`{descriptor['snapshot']['snapshotId']}`。\n\n"
            '服务器更新仓库代码后，在项目根目录执行：\n\n'
            '```bash\npython3 tools/install_annual_backtest_data.py --project-root /opt/m-quant\n```\n\n'
            '首次下载需要足够磁盘空间和网络连接；脚本支持断点续传，并核对分卷SHA-256、解压后数据库SHA-256和SQLite完整性后再启用。'
            '正确的已有快照会复用，错误的同名数据库不会被自动覆盖；原清单切换前保留备份。\n\n'
            '独立安装、离线安装及空间说明见附件INSTALL.md。数据包不包含账户、密钥或工程师上传文件。'
            '本Release分发已冻结的数据字节，不宣称任意策略均可三年回测，也不替代执行器的数据与交易规则检查。')
    if release is None:
        release = api('POST', '/releases', json={'tag_name': tag, 'target_commitish': target or repository['default_branch'],
                                              'name': '2023—2025 全A年度回测数据', 'body': body, 'draft': True,
                                              'prerelease': False, 'make_latest': 'false'})
        emit('draft_created', releaseId=release['id'], releaseTag=tag)
    elif release['draft'] and target:
        release = api('PATCH', f"/releases/{release['id']}", json={'tag_name': tag, 'target_commitish': target})
    if release['tag_name'] != tag:
        raise RuntimeError('GitHub返回的发布标签与数据清单不一致，停止发布')
    assets = {a['name']: a for a in api('GET', f"/releases/{release['id']}/assets?per_page=100")}
    upload_base = release['upload_url'].split('{', 1)[0]
    if urlsplit(upload_base).hostname != 'uploads.github.com':
        raise RuntimeError('GitHub上传地址异常')
    def upload(name):
        file = folder / name
        checksum = digest(file)
        existing = assets.get(name)
        if existing:
            if existing.get('state') == 'uploaded' and existing['size'] == file.stat().st_size and existing.get('digest') == 'sha256:' + checksum:
                emit('asset_present', file=name)
                return
            raise RuntimeError('Release中已有不同或未完成的同名附件，请核查后重试：' + name)
        if not release['draft']:
            raise RuntimeError('已发布Release缺少附件，拒绝在现有发布上混入不完整版本')
        stream = ProgressFile(file)
        emit('upload_started', file=name, bytes=len(stream))
        try:
            response = requests.post(upload_base + '?name=' + quote(name), data=stream,
                                    headers={**session.headers, 'Content-Type': 'application/octet-stream', 'Content-Length': str(len(stream))},
                                    timeout=(30, 180))
        finally:
            stream.close()
        if not response.ok:
            raise RuntimeError(f'附件上传失败：{name}，HTTP {response.status_code}；草稿保留以便重试')
        asset = response.json()
        if asset.get('state') != 'uploaded' or asset.get('size') != file.stat().st_size or asset.get('digest') != 'sha256:' + checksum:
            raise RuntimeError('GitHub返回的附件大小或SHA-256不匹配：' + name)
        emit('asset_uploaded', file=name, sha256=checksum)
    for name in names[:5]:
        upload(name)
    with ThreadPoolExecutor(max_workers=workers) as pool:
        list(pool.map(upload, names[5:]))
    if finalize and release['draft']:
        release = api('PATCH', f"/releases/{release['id']}", json={'tag_name': tag, 'draft': False, 'body': body, 'make_latest': 'false'})
        if release['tag_name'] != tag or release['draft']:
            raise RuntimeError('公开发布后的标签或状态不一致，请核对Release')
    receipt = {'repository': REPOSITORY, 'releaseId': release['id'], 'tag': tag, 'draft': release['draft'],
               'url': release['html_url'], 'assets': names}
    write_json(folder / 'publish-receipt.json', receipt)
    emit('publish_completed', **receipt)
    return receipt


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('folder', type=Path)
    parser.add_argument('--finalize', action='store_true', help='全部附件核验成功后公开发布')
    parser.add_argument('--target', help='新建Release对应的Git提交或分支')
    parser.add_argument('--workers', type=int, choices=range(1, 17), default=4)
    args = parser.parse_args()
    publish(args.folder, finalize=args.finalize, target=args.target, workers=args.workers)
