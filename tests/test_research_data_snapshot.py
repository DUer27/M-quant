"""Tiny, offline source-specific snapshots exercise the real CSV/manifest boundary."""
import csv
from hashlib import sha256
import json
from pathlib import Path
import sys
import tempfile
import unittest
from uuid import uuid4

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import factor_activity_engine as activity
import factor_return_mapping as mapping
from research_data_snapshot import load_research_snapshot


DATES = ['2025-01-02', '2025-01-03', '2025-01-06', '2025-01-07',
         '2025-01-08', '2025-01-09', '2025-01-10']


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def store_manifest(folder, manifest):
    (folder / 'manifest.json').write_text(json.dumps(manifest), encoding='utf-8')


def snapshot(root, source='sina', scope='factor-activity'):
    stocks = [{'code': f'{i:06d}', 'name': f'样本{i}'} for i in range(1, 9)]
    prices = {'sina': (10, 12), 'tencent': (10, 9)}
    rows = []
    for stock in stocks:
        for day in DATES:
            if day == '2025-01-03' or (stock == stocks[-1] and day < '2025-01-07'):
                continue
            opened, closed = prices[source]
            rows.append(dict(date=day, **stock, open=opened, close=closed, high=14, low=8,
                             volume=200, amount='' if source == 'tencent' else 205000,
                             source=source + '.daily.qfq', adjust='qfq', volume_unit='hands'))
    return write_snapshot(root, source, scope, stocks, rows, DATES)


def write_snapshot(root, source, scope, stocks, rows, dates):
    identity = 'md_' + str(uuid4())
    folder = root / 'outputs/research-market-data/snapshots' / identity
    folder.mkdir(parents=True)
    with (folder / 'daily.csv').open('w', newline='', encoding='utf-8') as output:
        writer = csv.DictWriter(output, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)
    (folder / 'calendar.json').write_text(json.dumps({'source': 'akshare.tool_trade_date_hist_sina',
                                                     'dates': dates}), encoding='utf-8')
    manifest = dict(schemaVersion='research-market-data.v1', snapshotId=identity, scope=scope, source=source,
                    sourceLabel={'sina': '新浪', 'tencent': '腾讯'}[source], createdAt='2025-01-10T18:00:00+08:00',
                    requestedAsOf=None, firstDate=dates[0], targetDate=dates[-1], lastDate=dates[-1],
                    stocks=stocks, assets=len(stocks), rows=len(rows), adjustment='qfq', volumeUnit='hands',
                    poolHash=sha256('\n'.join(x['code'] for x in stocks).encode()).hexdigest(),
                    dataPath='daily.csv', calendarPath='calendar.json', dataHash=digest(folder / 'daily.csv'),
                    calendarHash=digest(folder / 'calendar.json'), requestHash='1' * 64,
                    coverage=dict(requested=len(stocks), completed=len(stocks), failed=0, failures=[]))
    store_manifest(folder, manifest)
    return folder, manifest


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def load(self, manifest, **kwargs):
        return load_research_snapshot(self.root, manifest, 'factor-activity', **kwargs)

    def test_source_prices_reach_both_engines_and_real_calendar(self):
        for source, expected in [('sina', .2), ('tencent', -.1)]:
            _, fa = snapshot(self.root, source)
            frame, calendar, data = activity._load_source(self.root, activity.validated_config({}), fa)
            fields = activity._aligned_fields(frame, calendar)
            labels = activity._forward_labels(fields, 1)
            self.assertAlmostEqual(labels.loc['2025-01-09', '000001'], expected)
            self.assertTrue(pd.isna(fields['close'].loc['2025-01-03', '000001']))
            self.assertTrue(pd.isna(fields['open'].loc['2025-01-06', '000008']))
            self.assertEqual(activity.analyze(self.root, {}, fa)['data']['snapshotId'], fa['snapshotId'])

            _, rm = snapshot(self.root, source, 'return-mapping')
            pool = self.root / 'outputs/sources/akshare/index_enhancement/processed'
            pool.mkdir(parents=True, exist_ok=True)
            pd.DataFrame(rm['stocks']).to_csv(pool / 'csi500_pool.csv', index=False)
            config = mapping.validated_config({'horizon': 1, 'minCrossSection': 8,
                                              'factors': [{'id': 'momentum', 'lookback': 2}]})
            fields, data = mapping.load_market_data(self.root, config, rm)
            panel, dates = mapping.build_panel(fields, config)
            self.assertEqual(list(dates.strftime('%Y-%m-%d')), DATES)
            self.assertTrue(pd.isna(fields['close'].loc['2025-01-06', '000008']))
            signal = next(row for row in panel if row['date'] == pd.Timestamp('2025-01-09'))
            self.assertAlmostEqual(signal['y'][0], expected)
            self.assertEqual(data['codes'], ['000001','000002','000003','000004','000005','000006','000007','000008'])

    def test_fitted_report_warns_about_its_selected_source_and_adjustment(self):
        dates = list(pd.bdate_range('2024-01-02', periods=90).strftime('%Y-%m-%d'))
        stocks = [{'code':f'{i:06d}', 'name':f'样本{i}'} for i in range(1, 9)]
        rows = []
        for j, stock in enumerate(stocks, start=1):
            for i, day in enumerate(dates):
                close = 12 + j * .002 * (i + 1)
                rows.append(dict(date=day, **stock, open=close-.001*j, close=close, high=close+.1,
                                 low=close-.1, volume=200+i, amount=200000+i,
                                 source='sina.daily.qfq', adjust='qfq', volume_unit='hands'))
        _, manifest = write_snapshot(self.root, 'sina', 'return-mapping', stocks, rows, dates)
        pool = self.root / 'outputs/sources/akshare/index_enhancement/processed'
        pool.mkdir(parents=True)
        pd.DataFrame(stocks).to_csv(pool / 'csi500_pool.csv', index=False)
        result = mapping.fit_model({'projectRoot':str(self.root), 'marketData':manifest,
                                    'config':{'horizon':1, 'minCrossSection':8, 'minTrainPeriods':24,
                                              'holdoutPeriods':10, 'asOf':dates[-6],
                                              'factors':[{'id':'momentum','lookback':3}]}})
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(result['data']['sources'], ['sina'])
        self.assertEqual(result['data']['rawEnd'], dates[-6])
        self.assertGreater(manifest['lastDate'], result['data']['rawEnd'])
        warnings = ' '.join(result['warnings'])
        self.assertNotIn('混合AkShare和腾讯补采', warnings)
        self.assertIn('新浪', warnings)
        self.assertIn('回溯复权', warnings)
        self.assertIn('PIT', warnings)

    def test_metadata_and_data_paths_must_match_published_snapshot(self):
        folder, manifest = snapshot(self.root)
        for key, value in [('dataHash','f'*64), ('calendarHash','f'*64), ('source','eastmoney'),
                           ('scope','return-mapping'), ('requestHash', int('1' * 64)), ('volumeUnit','shares'), ('adjustment','none'),
                           ('schemaVersion','other'), ('poolHash','0'*64), ('rows',True), ('assets',7),
                           ('lastDate', '2025-01-03'), ('coverage',dict(requested=8, completed=7, failed=1, failures=[])),
                           ('dataPath','../elsewhere.csv'), ('calendarPath',str(folder/'calendar.json'))]:
            changed = {**manifest, key:value}
            with self.subTest(key=key), self.assertRaises(ValueError):
                store_manifest(folder, changed)
                self.load(changed)
        store_manifest(folder, manifest)
        with self.assertRaises(ValueError):
            self.load({**manifest, 'sourceLabel':'其他名称'})
        for key in ('source', 'requestHash', 'coverage', 'requestedAsOf'):
            changed = {k:v for k,v in manifest.items() if k != key}
            store_manifest(folder, changed)
            with self.subTest(missing=key), self.assertRaises(ValueError):
                self.load(changed)

    def test_rejects_symlinks_to_real_files_even_with_matching_hash(self):
        folder, manifest = snapshot(self.root)
        for filename in ('manifest.json','daily.csv','calendar.json'):
            path = folder / filename
            outside = self.root / filename
            path.rename(outside)
            path.symlink_to(outside)
            with self.subTest(filename=filename), self.assertRaises(ValueError):
                self.load(manifest)
            path.unlink()
            outside.rename(path)
        outside = self.root / 'redirected'
        folder.rename(outside)
        folder.symlink_to(outside, target_is_directory=True)
        with self.assertRaises(ValueError):
            self.load(manifest)

    def test_invalid_row_content_with_matching_hash_fails(self):
        for field, value in [('source','eastmoney.daily.qfq'), ('adjust','none'), ('volume_unit','shares'),
                             ('date','2025-01-04'), ('code','000009'), ('name',''), ('close','bad'),
                             ('open','inf'), ('low','13'), ('volume',-10), ('amount','bad')]:
            folder, manifest = snapshot(self.root)
            path = folder / 'daily.csv'
            frame = pd.read_csv(path, dtype=str)
            frame.loc[0, field] = str(value)
            frame.to_csv(path,index=False)
            manifest['dataHash'] = digest(path)
            store_manifest(folder, manifest)
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.load(manifest)

    def test_rejects_ambiguous_duplicate_headers(self):
        folder, manifest = snapshot(self.root)
        path = folder / 'daily.csv'
        lines = path.read_text().splitlines()
        lines = [lines[0] + ',close'] + [line + ',1' for line in lines[1:]]
        path.write_text('\n'.join(lines) + '\n')
        manifest['dataHash'] = digest(path)
        store_manifest(folder, manifest)
        with self.assertRaises(ValueError):
            self.load(manifest)

    def test_invalid_number_has_a_field_error_without_echoing_external_input(self):
        folder, manifest = snapshot(self.root)
        path = folder / 'daily.csv'
        path.write_text(path.read_text().replace(',205000,', ',invalid-provider-body,', 1))
        manifest['dataHash'] = digest(path)
        store_manifest(folder, manifest)
        with self.assertRaisesRegex(ValueError, 'amount|成交额') as error:
            self.load(manifest)
        self.assertNotIn('invalid-provider-body', str(error.exception))

    def test_duplicate_rows_and_missing_target_bar_or_column_fail(self):
        for change in ('duplicate', 'missing-bar', 'missing-column'):
            folder, manifest = snapshot(self.root)
            path = folder / 'daily.csv'
            frame = pd.read_csv(path, dtype=str)
            if change == 'duplicate':
                frame = pd.concat([frame, frame.iloc[[0]]], ignore_index=True)
            elif change == 'missing-bar':
                frame = frame.iloc[:-1]
            else:
                frame = frame.drop(columns=['amount'])
            frame.to_csv(path, index=False)
            manifest.update(dataHash=digest(path), rows=len(frame))
            store_manifest(folder, manifest)
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.load(manifest)

    def test_true_calendar_and_order_are_required(self):
        for calendar in ({'dates':DATES}, {'source':'weekdays', 'dates':DATES},
                         {'source':'akshare.tool_trade_date_hist_sina','dates':DATES[::-1]},
                         {'source':'akshare.tool_trade_date_hist_sina','dates':DATES + DATES[-1:]}):
            folder, manifest = snapshot(self.root)
            path = folder / 'calendar.json'
            path.write_text(json.dumps(calendar), encoding='utf-8')
            manifest['calendarHash'] = digest(path)
            store_manifest(folder, manifest)
            with self.assertRaises(ValueError):
                self.load(manifest)

    def test_tencent_amount_is_missing_and_liquidity_requires_real_amount(self):
        _, fa = snapshot(self.root, 'tencent')
        frame, _, _ = self.load(fa)
        self.assertTrue(frame['amount'].isna().all())
        with self.assertRaisesRegex(ValueError, '成交额'):
            activity.analyze(self.root, {'factors':[{'id':'liquidity','enabled':True}]}, fa)
        _, rm = snapshot(self.root, 'tencent', 'return-mapping')
        with self.assertRaisesRegex(ValueError, '成交额'):
            mapping.fit_model({'projectRoot':str(self.root), 'marketData':rm,
                               'config':{'factors':[{'id':'liquidity','enabled':True}]}})
