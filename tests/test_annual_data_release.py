"""验证实际打包、安装、恢复和错误隔离，不依赖公网或真实回测账户。"""
import hashlib
from contextlib import closing, redirect_stdout
import io
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
from build_annual_data_release import build
from install_annual_backtest_data import digest, download_part, install, install_lock, read_json, validate_descriptor
import publish_annual_data_release as publisher


class Response(io.BytesIO):
    def __init__(self, body, status=200, headers=None):
        super().__init__(body)
        self.status, self.headers = status, headers or {}


class AnnualReleaseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='mquant-annual-release-')
        self.root = Path(self.temp.name)
        source = self.root / 'source/outputs/long-backtest'
        source.mkdir(parents=True)
        database = self.root / 'fixture.sqlite'
        with closing(sqlite3.connect(database)) as connection, connection:
            connection.execute('CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT)')
            connection.execute('INSERT INTO meta VALUES (?,?)', ('schema', json.dumps('mquant-long-snapshot.v1')))
            connection.execute('CREATE TABLE payload(value TEXT)')
            connection.execute('INSERT INTO payload VALUES (?)', ('原始冻结输入' * 200,))
        self.identity = digest(database)
        self.manifest = {'snapshotId': self.identity, 'sha256': self.identity, 'file': 'data.sqlite', 'counts': {'securities': 1}}
        folder = source / 'snapshots' / self.identity
        folder.mkdir(parents=True)
        database.replace(folder / 'data.sqlite')
        for file in (source / 'latest-snapshot.json', folder / 'manifest.json'):
            file.write_text(json.dumps(self.manifest), encoding='utf-8')
        with redirect_stdout(io.StringIO()):
            self.bundle = build(self.root / 'source', self.root / 'bundles', part_bytes=100)
        self.descriptor = read_json(self.bundle / 'annual-data-release.json')

    def tearDown(self):
        self.temp.cleanup()

    def test_round_trip_and_idempotency(self):
        self.assertGreater(len(self.descriptor['parts']), 1)
        project = self.root / 'installed'
        result = install(self.descriptor, project, from_dir=self.bundle)
        self.assertEqual(digest(result['database']), self.identity)
        again = install(self.descriptor, project, from_dir=self.bundle)
        self.assertEqual(again['status'], 'already_present')
        self.assertFalse(again['manifestUpdated'])

    def test_bad_part_preserves_old_manifest(self):
        project = self.root / 'bad-part'
        latest = project / 'outputs/long-backtest/latest-snapshot.json'
        latest.parent.mkdir(parents=True)
        latest.write_text('{"old":true}', encoding='utf-8')
        file = self.bundle / self.descriptor['parts'][0]['name']
        file.write_bytes(b'broken')
        with self.assertRaisesRegex(ValueError, '分卷'):
            install(self.descriptor, project, from_dir=self.bundle)
        self.assertEqual(read_json(latest), {'old': True})
        self.assertFalse((latest.parent / 'snapshots' / self.identity / 'data.sqlite').exists())

    def test_wrong_database_hash_does_not_publish(self):
        project = self.root / 'bad-db'
        bad = json.loads(json.dumps(self.descriptor))
        bad['snapshot']['snapshotId'] = bad['snapshot']['sha256'] = 'a' * 64
        with self.assertRaisesRegex(ValueError, 'SHA-256'):
            install(bad, project, from_dir=self.bundle)
        self.assertFalse((project / 'outputs/long-backtest/latest-snapshot.json').exists())

    def test_existing_wrong_database_is_not_overwritten(self):
        project = self.root / 'existing'
        file = project / 'outputs/long-backtest/snapshots' / self.identity / 'data.sqlite'
        file.parent.mkdir(parents=True)
        file.write_bytes(b'keep-existing')
        with self.assertRaisesRegex(ValueError, '拒绝覆盖'):
            install(self.descriptor, project, from_dir=self.bundle)
        self.assertEqual(file.read_bytes(), b'keep-existing')

    def test_replacing_latest_keeps_backup(self):
        project = self.root / 'backup'
        root = project / 'outputs/long-backtest'
        root.mkdir(parents=True)
        (root / 'latest-snapshot.json').write_text('{"old":true}', encoding='utf-8')
        install(self.descriptor, project, from_dir=self.bundle)
        backups = list((root / 'manifest-history').glob('*.json'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(read_json(backups[0]), {'old': True})

    def test_unsafe_filename_rejected(self):
        bad = json.loads(json.dumps(self.descriptor))
        bad['parts'][0]['name'] = '../escape.part001'
        with self.assertRaises(ValueError):
            validate_descriptor(bad)

    def test_concurrent_install_is_blocked(self):
        root = self.root / 'lock'
        root.mkdir()
        with install_lock(root):
            with self.assertRaises(RuntimeError):
                with install_lock(root):
                    pass
        self.assertFalse((root / '.annual-data-install.lock').exists())

    def test_download_resumes_interrupted_transfer(self):
        file = self.root / 'download.part001'
        partial = file.with_name(file.name + '.partial')
        partial.write_bytes(b'abc')
        calls = []
        def opener(request, timeout):
            calls.append(request.get_header('Range'))
            return Response(b'defgh', 206, {'Content-Range': 'bytes 3-7/8'})
        download_part('https://github.com/test', file, 8, hashlib.sha256(b'abcdefgh').hexdigest(), opener=opener, attempts=1)
        self.assertEqual(calls, ['bytes=3-'])
        self.assertEqual(file.read_bytes(), b'abcdefgh')

    def test_ignored_range_restarts_and_corruption_fails(self):
        file = self.root / 'restart.part001'
        file.with_name(file.name + '.partial').write_bytes(b'abc')
        download_part('https://github.com/test', file, 8, hashlib.sha256(b'abcdefgh').hexdigest(),
                      opener=lambda *a, **k: Response(b'abcdefgh'), attempts=1)
        self.assertEqual(file.read_bytes(), b'abcdefgh')
        with self.assertRaises(RuntimeError):
            download_part('https://github.com/test', self.root / 'corrupt.part001', 8, '0' * 64,
                          opener=lambda *a, **k: Response(b'abcdefgh'), attempts=1)

    def test_parallel_download_keeps_part_order(self):
        def fetch(url, destination, size, checksum):
            Path(destination).write_bytes((self.bundle / Path(destination).name).read_bytes())
            return destination
        with patch('install_annual_backtest_data.download_part', side_effect=fetch):
            result = install(self.descriptor, self.root / 'network', workers=4)
        self.assertEqual(digest(result['database']), self.identity)

    def test_publish_reuses_existing_asset_and_finishes_remaining_parts(self):
        uploaded = []
        release = {'id': 1, 'tag_name': self.descriptor['releaseTag'], 'draft': True,
                   'html_url': 'https://github.com/DUer27/M-quant/releases/test',
                   'upload_url': 'https://uploads.github.com/repos/DUer27/M-quant/releases/1/assets{?name}'}
        def response(value):
            return SimpleNamespace(ok=True, status_code=200, json=lambda: value)
        class Session:
            headers = {}
            def request(self, method, url, **kwargs):
                if url.endswith('/DUer27/M-quant'):
                    return response({'permissions': {'push': True}, 'default_branch': 'main'})
                if '/releases?' in url:
                    return response([release])
                if '/assets?' in url:
                    file = self_outer.bundle / 'annual-data-release.json'
                    return response([{'name': file.name, 'state': 'uploaded', 'size': file.stat().st_size, 'digest': 'sha256:' + digest(file)}])
                if method == 'PATCH':
                    self_outer.assertEqual(kwargs['json'].get('tag_name'), self_outer.descriptor['releaseTag'])
                    return response({**release, **kwargs['json']})
                raise AssertionError((method, url))
        self_outer = self
        def upload(url, data, **kwargs):
            name = parse_qs(urlsplit(url).query)['name'][0]
            content = b''.join(iter(lambda: data.read(1000), b''))
            uploaded.append(name)
            return response({'state': 'uploaded', 'size': len(content), 'digest': 'sha256:' + hashlib.sha256(content).hexdigest()})
        with patch.object(publisher, 'token', return_value='fixture-only'), patch.object(publisher.requests, 'Session', return_value=Session()), patch.object(publisher.requests, 'post', side_effect=upload):
            result = publisher.publish(self.bundle, finalize=True, target='fixture-commit', workers=4)
        self.assertFalse(result['draft'])
        self.assertNotIn('annual-data-release.json', uploaded)
        self.assertEqual(len(uploaded), 4 + len(self.descriptor['parts']))


if __name__ == '__main__':
    unittest.main()
