"""验证Windows短暂读锁不会使长任务因进度文件更新而丢弃计算。"""
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from prepare_long_backtest import atomic, read


class AtomicWriteTests(unittest.TestCase):
    @unittest.skipUnless(os.name == 'nt', '仅Windows具有该文件共享删除限制')
    def test_native_read_handle_can_close_before_atomic_replace_retries(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)/'status.json'
            atomic(path, {'state': 'old'})
            locked = path.open('r', encoding='utf-8')
            release = threading.Timer(.15, locked.close)
            release.start()
            try:
                atomic(path, {'state': 'new'})
            finally:
                release.join(timeout=2)
                locked.close()
            self.assertEqual(read(path), {'state': 'new'})
            self.assertEqual(list(Path(folder).glob('*.tmp')), [])

    def test_persistent_denial_preserves_previous_file_and_recoverable_temporary(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)/'status.json'
            atomic(path, {'state': 'old'})
            with patch.object(Path, 'replace', side_effect=PermissionError('持续文件占用')):
                with patch('prepare_long_backtest.time.sleep'):
                    with self.assertRaises(PermissionError):
                        atomic(path, {'state': 'new'})
            self.assertEqual(read(path), {'state': 'old'})
            temporary = list(Path(folder).glob('*.tmp'))
            self.assertEqual(len(temporary), 1)
            self.assertEqual(read(temporary[0]), {'state': 'new'})


if __name__ == '__main__':
    unittest.main()
