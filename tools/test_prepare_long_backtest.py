import importlib.util
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

spec = importlib.util.spec_from_file_location('prepare_long_backtest', Path(__file__).with_name('prepare_long_backtest.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class AnnualPreparationTests(unittest.TestCase):
    def test_inventory_reports_actual_year_rows_without_publishing_returns(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            market = root / 'outputs/live-market-data'
            (market / 'history-backfill').mkdir(parents=True)
            module.atomic(market / 'history-backfill/universe.json', {'stocks': [
                {'code': '600000', 'listed_date': '2000-01-01'}, {'code': '600001', 'listed_date': '2024-01-01'}]})
            module.atomic(market / 'history-backfill/calendar.json', {'dates': ['2023-01-03', '2024-01-02', '2025-01-02']})
            folder = market / 'history-archive/daily/sina-none'
            folder.mkdir(parents=True)
            (folder / '600000.csv').write_text('date,code,open,close,volume,adjust\n2023-01-03,600000,10,10,100,none\n2025-01-02,600000,10,10,100,none\n', encoding='utf-8')
            output = root / 'outputs/long-backtest'
            result = module.inventory(root, output)
            self.assertEqual(result['rows'], 2)
            self.assertEqual(result['years']['2023']['rows'], 1)
            self.assertEqual(result['years']['2024']['rows'], 0)
            self.assertFalse(result['canRunBacktest'])
            self.assertEqual(result['state'], 'blocked')
            self.assertFalse((output / 'latest-snapshot.json').exists())

    def test_bundle_streams_jsonl_into_immutable_sqlite_and_preserves_unique_rows(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            bundle = folder / 'bundle'
            bundle.mkdir()
            meta = {'schema': 'mquant-long-snapshot.v1', 'evidence': {key: {'verified': True, 'source': 'synthetic-test-only'} for key in module.REQUIRED}}
            module.atomic(bundle / 'meta.json', meta)
            rows = {'calendar': [{'date': '2023-01-03'}],
                    'securities': [{'code': '600000', 'name': '合成测试', 'exchange': 'sh', 'ipo_date': '2000-01-01', 'out_date': None, 'source': 'test'}],
                    'bars': [{'date': '2023-01-03', 'code': '600000', 'payload': {'close': 10}}],
                    'memberships': [{'date': '2023-01-03', 'code': '600000', 'available_at': '2023-01-03T15:00:00+08:00', 'source': 'test'}],
                    'factors': [], 'actions': [], 'benchmark': [{'date': '2023-01-03', 'close': 100}]}
            for name, values in rows.items():
                (bundle / (name + '.jsonl')).write_text(''.join(json.dumps(row) + '\n' for row in values), encoding='utf-8')
            output = folder / 'output'
            result = module.build_bundle(bundle, output)
            file = output / 'snapshots' / result['snapshotId'] / 'data.sqlite'
            self.assertEqual(module.digest(file), result['snapshotId'])
            self.assertEqual(result['counts']['bars'], 1)
            with closing(sqlite3.connect(file)) as db:
                self.assertEqual(db.execute('SELECT count(*) FROM bars').fetchone()[0], 1)
                self.assertEqual(db.execute('PRAGMA integrity_check').fetchone()[0], 'ok')
            self.assertEqual(result['status'], 'awaiting_engine_audit')

    def test_unverified_evidence_cannot_be_published_as_snapshot(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            module.atomic(folder / 'meta.json', {'schema': 'mquant-long-snapshot.v1', 'evidence': {}})
            with self.assertRaisesRegex(ValueError, '来源证据缺失'):
                module.build_bundle(folder, folder / 'output')


if __name__ == '__main__':
    unittest.main()
