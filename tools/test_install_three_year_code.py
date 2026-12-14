"""只在临时目录中验证上传包，不需要平台服务或真实数据。"""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

if __package__:
    from . import install_three_year_code as cli
else:
    import install_three_year_code as cli


class Installer(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        self.root, self.package, self.backup = [base / name for name in ['root', 'package', 'backup']]
        self.root.mkdir()
        self.names = ['tools/start.py', 'docs/说明.md', cli.PLATFORM + 'data/strategy-definitions.json']
        self.files = {}
        for i, name in enumerate(self.names):
            payload = b'[]\n' if i == 2 else b'new\n'
            file = self.package / 'code' / name
            file.parent.mkdir(parents=True)
            file.write_bytes(payload)
            self.files[name] = {'from': [cli.digest(b'old\n') if i == 0 else None], 'sha256': cli.digest(payload)}
        self.existing = self.root / self.names[0]
        self.existing.parent.mkdir()
        self.existing.write_bytes(b'old\r\n')
        self.extra = self.root / self.names[1]
        self.manifest()

    def manifest(self):
        data = dict(schema='mquant-code-release.v1', baseCommit='fixture', files=self.files)
        (self.package / 'code-manifest.json').write_text(json.dumps(data), encoding='utf-8')

    def invoke(self, action):
        return cli.execute(action, self.root, self.package, self.backup)

    def test_cycle(self):
        self.assertEqual(self.invoke('check'), (3, 3))
        self.assertFalse(self.backup.exists())
        self.assertEqual(self.invoke('apply'), (3, 3))
        self.assertEqual(self.existing.read_bytes(), b'new\n')
        self.assertEqual(self.extra.read_bytes(), b'new\n')
        self.assertEqual(self.invoke('apply'), (3, 0))
        self.assertEqual(self.invoke('rollback'), (3, 3))
        self.assertEqual(self.existing.read_bytes(), b'old\r\n')
        self.assertFalse(self.extra.exists())
        self.assertEqual(self.invoke('rollback'), (3, 0))
        with self.assertRaises(ValueError):
            self.invoke('apply')

    def test_prior_local_edits_and_missing_required_file(self):
        self.existing.write_bytes(b'local')
        with self.assertRaises(ValueError):
            self.invoke('apply')
        self.assertEqual(self.existing.read_bytes(), b'local')
        self.existing.unlink()
        with self.assertRaises(ValueError):
            self.invoke('check')
        self.assertFalse(self.backup.exists())

    def test_line_endings_skip_exact_content(self):
        self.existing.write_bytes(b'new\r\n')
        self.assertEqual(self.invoke('apply'), (3, 2))
        self.invoke('rollback')
        self.assertEqual(self.existing.read_bytes(), b'new\r\n')

    def test_reject_changed_package_or_damaged_backup(self):
        file = self.package / 'code' / self.names[-1]
        file.write_bytes(b'invalid')
        with self.assertRaises(ValueError):
            self.invoke('apply')
        self.assertFalse(self.backup.exists())
        file.write_bytes(b'[]\r\n')
        self.invoke('apply')
        (self.backup / 'originals' / self.names[0]).write_bytes(b'changed')
        with self.assertRaises(ValueError):
            self.invoke('rollback')
        self.assertTrue(self.extra.is_file())

    def test_rollback_validates_every_file_before_writing(self):
        self.invoke('apply')
        self.extra.write_bytes(b'local edit')
        with self.assertRaises(ValueError):
            self.invoke('rollback')
        self.assertEqual(self.existing.read_bytes(), b'new\n')
        self.assertEqual(self.extra.read_bytes(), b'local edit')

    def test_refuse_unknown_paths(self):
        for bad in ['tools/../stolen.py', r'tools\evil.py', '/tools/a.py', 'tools//bad.py', 'tools/.env',
                    'tools/secret.py', 'tools/id_rsa.py', 'outputs/a.mjs', 'docs/bad.ini', 'tools/credentials.py',
                    cli.PLATFORM + 'data/unknown.json', cli.PLATFORM + 'data/override.js',
                    cli.PLATFORM + 'config/other.mjs', 'tools/dump.sqlite', 'tools/../data/key.js']:
            with self.subTest(name=bad):
                self.assertFalse(cli.allowed(bad))
        self.files['tools/../bad.py'] = self.files[self.names[0]]
        self.manifest()
        with self.assertRaises(ValueError):
            self.invoke('check')

    def test_refuse_backup_inside_root(self):
        self.backup = self.root / 'backup'
        with self.assertRaises(ValueError):
            self.invoke('apply')

    def test_hardlink_rejected(self):
        os.link(self.existing, self.root / 'linked')
        with self.assertRaises(ValueError):
            self.invoke('check')

    def test_symlink_rejected(self):
        try:
            (self.root / 'docs').symlink_to(self.root / 'tools', target_is_directory=True)
        except OSError as exc:
            if os.name != 'nt' or exc.winerror != 1314:
                raise
            # 普通 Windows 账户可以在测试目录下创建目录联接，验证同一路径防护。
            subprocess.run(['powershell.exe', '-NoProfile', '-Command',
                            "New-Item -ItemType Junction -Path docs -Target (Resolve-Path -LiteralPath tools).Path "
                            "-ErrorAction Stop | Out-Null"], cwd=self.root, check=True,
                           creationflags=subprocess.CREATE_NO_WINDOW)
            self.addCleanup((self.root / 'docs').rmdir)
        with self.assertRaises(ValueError):
            self.invoke('apply')

    def test_mutation_between_plan_and_update_restores_prior_files(self):
        original = cli.replace

        def concurrent(path, old, new):
            if path == self.extra:
                self.extra.parent.mkdir(exist_ok=True)
                self.extra.write_bytes(b'local')
            original(path, old, new)

        with patch.object(cli, 'replace', side_effect=concurrent), self.assertRaises(ValueError):
            self.invoke('apply')
        self.assertEqual(self.existing.read_bytes(), b'old\r\n')
        self.assertEqual(self.extra.read_bytes(), b'local')

    def test_exclusive_lock(self):
        with cli.locked(self.root), self.assertRaises((OSError, ValueError)):
            self.invoke('apply')
        self.assertFalse(self.backup.exists())

    def test_duplicate_json_key_rejected(self):
        (self.package / 'code-manifest.json').write_text('{"files":{}, "files":{}}', encoding='utf-8')
        with self.assertRaisesRegex(ValueError, '重复键'):
            self.invoke('check')

    def test_nonoverlapping_root_and_package(self):
        with self.assertRaises(ValueError):
            cli.execute('check', self.root, self.root / 'tools')

    def test_corrupt_rollback_index_cannot_remove_existing_files(self):
        self.invoke('apply')
        index_path = self.backup / 'backup.json'
        index = json.loads(index_path.read_text(encoding='utf-8'))
        index['files'][self.names[0]]['original'] = None
        index_path.write_text(json.dumps(index), encoding='utf-8')
        with self.assertRaises(ValueError):
            self.invoke('rollback')
        self.assertEqual(self.existing.read_bytes(), b'new\n')

    def test_failed_restore_compensates(self):
        self.invoke('apply')
        original = cli.replace

        def failure(path, old, new):
            if path == self.extra:
                raise OSError('test')
            original(path, old, new)

        with patch.object(cli, 'replace', side_effect=failure), self.assertRaises(ValueError):
            self.invoke('rollback')
        self.assertEqual(self.existing.read_bytes(), b'new\n')
        self.assertEqual(self.extra.read_bytes(), b'new\n')


if __name__ == '__main__':
    unittest.main()
