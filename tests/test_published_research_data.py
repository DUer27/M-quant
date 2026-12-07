"""Offline publication imports bind actual bytes and retain their original providers."""
import csv
import hashlib
import json
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import research_market_data as worker
from research_data_snapshot import load_research_snapshot


def canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode()


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


class PublishedResearchTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.live = self.root / 'outputs/live-market-data'
        self.run_id = '20250107T183000-fixture'
        self.source = self.live / 'snapshots' / self.run_id / 'daily-qfq.csv'
        self.source.parent.mkdir(parents=True)
        self.stocks = [{'code': '000001', 'name': '甲'}, {'code': '600000', 'name': '乙'}]
        self.dates = ['2025-01-02', '2025-01-03', '2025-01-06', '2025-01-07']
        self.rows = [dict(date=d, **s, open=10, close=12, high=13, low=9, volume=100,
                          amount=120000, source='sina.daily.qfq', adjust='qfq',
                          security=s['code'] + ('.XSHG' if s['code'].startswith('6') else '.XSHE'))
                     for s in self.stocks for d in self.dates if d != '2025-01-03']
        self.write_source()
        self.calendar = self.live / 'calendar.json'
        self.calendar.write_bytes(canonical({'source': worker.CALENDAR_SOURCE, 'dates': self.dates}))
        self.publication = dict(run_id=self.run_id, data_date='2025-01-07', snapshot=str(self.source),
                                rows=6, stocks=2, pool_hash=digest(b'000001\n600000'), pool_version=4,
                                pool_id='fixture-pool', source_counts={'sina.daily.qfq': 2},
                                adjust='qfq', volume_unit='hands')
        self.status = self.live / 'status.json'
        self.write_status()
        self.job_id = str(uuid4())
        self.job = self.root / 'outputs/research-market-data/jobs' / self.job_id
        self.job.mkdir(parents=True)
        self.request = dict(jobId=self.job_id, snapshotId='md_' + str(uuid4()), scope='factor-activity',
                            source='published', sourceLabel='采集中心已发布日线', requestedAsOf=None,
                            stocks=self.stocks, poolHash=self.publication['pool_hash'], requestHash='a' * 64,
                            startDate='2025-01-02', minHistoryDays=2, completedBarAfter='16:30',
                            requireAmount=False)
        self.bind_request()

    def write_source(self):
        with self.source.open('w', encoding='utf-8', newline='') as stream:
            writer = csv.DictWriter(stream, fieldnames=list(self.rows[0]))
            writer.writeheader()
            writer.writerows(self.rows)

    def write_status(self):
        self.status.write_bytes(canonical({'state': 'ready', 'last_success': self.publication}))

    def bind_request(self):
        self.request['publicationOrigin'] = dict(
            schema='published-market-data-origin.v1', publicationPath='source-publication.json',
            publicationHash=digest(canonical(self.publication)),
            sourcePath=self.source.relative_to(self.root).as_posix(), sourceHash=digest(self.source.read_bytes()),
            calendarHash=digest(self.calendar.read_bytes()), sourceCounts=self.publication['source_counts'].copy())

    def run_import(self):
        function = getattr(worker, 'import_published', None)
        if function is None:
            self.fail('published 本地导入尚未实现')
        return function(self.request, self.root)

    def manifest(self):
        return json.loads((self.job / 'candidate/manifest.json').read_bytes())

    def archive(self):
        manifest = self.manifest()
        folder = self.root / 'outputs/research-market-data/snapshots' / manifest['snapshotId']
        folder.parent.mkdir(parents=True)
        shutil.move(str(self.job / 'candidate'), folder)
        return folder, manifest

    def test_import_keeps_real_provider_prices_and_calendar_without_network(self):
        before = {p: p.read_bytes() for p in (self.source, self.calendar, self.status)}
        with patch.object(worker, 'fetch_selected', side_effect=AssertionError('network forbidden')):
            self.assertEqual(self.run_import()['state'], 'succeeded')
        folder, manifest = self.archive()
        self.assertEqual(manifest['origin'], self.request['publicationOrigin'])
        self.assertEqual((folder / 'source-publication.json').read_bytes(), canonical(self.publication))
        frame, calendar, _ = load_research_snapshot(self.root, manifest, 'factor-activity')
        self.assertEqual(set(frame.source), {'sina.daily.qfq'})
        self.assertEqual(frame.close.tolist(), [12] * 6)
        self.assertEqual(list(calendar.strftime('%Y-%m-%d')), self.dates)
        self.assertFalse(frame.date.eq(pd.Timestamp('2025-01-03')).any())
        for path, raw in before.items():
            self.assertEqual(path.read_bytes(), raw)
        # Archived evidence is self-contained after the live publication advances.
        self.status.write_text('{}')
        self.source.unlink()
        load_research_snapshot(self.root, manifest, 'factor-activity')

    def test_asof_slices_candidate_but_binds_complete_original_inputs(self):
        self.request['requestedAsOf'] = '2025-01-06'
        self.request['minHistoryDays'] = 1
        self.assertEqual(self.run_import()['state'], 'succeeded')
        manifest = self.manifest()
        self.assertEqual((manifest['targetDate'], manifest['rows']), ('2025-01-06', 4))
        self.assertEqual(manifest['origin']['sourceHash'], digest(self.source.read_bytes()))
        self.assertNotEqual(manifest['dataHash'], manifest['origin']['sourceHash'])
        _, manifest = self.archive()
        load_research_snapshot(self.root, manifest, 'factor-activity')

    def test_exact_requested_pool_cannot_be_replaced_or_intersected(self):
        self.request['stocks'] = [self.stocks[0], {'code': '000002', 'name': '丙'}]
        self.request['poolHash'] = digest(b'000001\n000002')
        with self.assertRaisesRegex(ValueError, '股票池|发布.*请求|缺'):
            self.run_import()
        self.assertFalse((self.job / 'candidate').exists())

    def test_publication_metadata_units_sources_and_names_are_checked(self):
        cases = [('adjust', 'none'), ('volume_unit', 'shares'), ('rows', 7), ('stocks', True),
                 ('data_date', '2025-01-06'), ('pool_hash', 'f' * 64),
                 ('source_counts', {'eastmoney.daily.qfq': 2})]
        for key, value in cases:
            original = self.publication[key]
            self.publication[key] = value
            self.write_status()
            self.bind_request()
            with self.subTest(field=key), self.assertRaises(ValueError):
                self.run_import()
            self.assertFalse((self.job / 'candidate').exists())
            self.publication[key] = original
        self.write_status()
        self.request['stocks'] = [dict(self.stocks[0], name='旧名称'), self.stocks[1]]
        self.bind_request()
        with self.assertRaises(ValueError):
            self.run_import()

    def test_original_bytes_must_still_match_the_node_preflight(self):
        self.source.write_bytes(self.source.read_bytes().replace(b',12,', b',11,', 1))
        with self.assertRaisesRegex(ValueError, '变化|指纹|发布'):
            self.run_import()
        self.assertFalse((self.job / 'candidate').exists())

    def test_mixed_provider_within_a_security_invalid_calendar_and_missing_amount_reject(self):
        self.rows[0]['source'] = 'eastmoney.daily.qfq'
        self.write_source()
        self.bind_request()
        with self.assertRaises(ValueError):
            self.run_import()
        self.rows[0]['source'] = 'sina.daily.qfq'
        self.rows[0]['amount'] = ''
        self.write_source()
        self.bind_request()
        self.request['requireAmount'] = True
        with self.assertRaisesRegex(ValueError, '成交额'):
            self.run_import()
        self.request['requireAmount'] = False
        self.calendar.write_bytes(canonical({'source': 'weekdays', 'dates': self.dates}))
        self.bind_request()
        with self.assertRaisesRegex(ValueError, '日历'):
            self.run_import()

    def test_change_while_writing_candidate_rejects_and_removes_candidate(self):
        original = pd.DataFrame.to_csv
        def changing(frame, *args, **kwargs):
            result = original(frame, *args, **kwargs)
            self.calendar.write_bytes(self.calendar.read_bytes() + b' ')
            return result
        with patch.object(pd.DataFrame, 'to_csv', changing), self.assertRaisesRegex(ValueError, '变化|指纹'):
            self.run_import()
        self.assertFalse((self.job / 'candidate').exists())

    def test_input_symlinks_and_source_path_escape_are_rejected(self):
        target = self.root / 'elsewhere.csv'
        self.source.rename(target)
        self.source.symlink_to(target)
        with self.assertRaises(ValueError):
            self.run_import()
        self.source.unlink()
        target.rename(self.source)
        self.publication['snapshot'] = str(self.root.parent / 'outside.csv')
        self.write_status()
        self.bind_request()
        with self.assertRaises(ValueError):
            self.run_import()

    def test_archived_origin_publication_and_sources_cannot_be_forged(self):
        self.run_import()
        folder, manifest = self.archive()
        for mode in ('evidence', 'origin', 'missing-evidence', 'source'):
            with self.subTest(mode=mode):
                evidence = folder / 'source-publication.json'
                original = evidence.read_bytes()
                changed = json.loads(json.dumps(manifest))
                if mode == 'evidence':
                    evidence.write_bytes(canonical({**self.publication, 'volume_unit': 'shares'}))
                    changed['origin']['publicationHash'] = digest(evidence.read_bytes())
                elif mode == 'origin':
                    changed['origin']['sourceCounts'] = {'tencent.daily.qfq': 2}
                elif mode == 'missing-evidence':
                    evidence.unlink()
                else:
                    path = folder / 'daily.csv'
                    raw = path.read_bytes()
                    path.write_bytes(raw.replace(b'sina.daily.qfq', b'published.daily.qfq'))
                    changed['dataHash'] = digest(path.read_bytes())
                (folder / 'manifest.json').write_bytes(canonical(changed))
                with self.assertRaises(ValueError):
                    load_research_snapshot(self.root, changed, 'factor-activity')
                evidence.write_bytes(original)
                if mode == 'source':
                    path.write_bytes(raw)
        (folder / 'manifest.json').write_bytes(canonical(manifest))

    def test_liquidity_requirement_is_rechecked_when_reading_archived_snapshot(self):
        self.rows[0]['amount'] = ''
        self.write_source()
        self.bind_request()
        self.run_import()
        _, manifest = self.archive()
        load_research_snapshot(self.root, manifest, 'factor-activity')
        with self.assertRaisesRegex(ValueError, '成交额'):
            load_research_snapshot(self.root, manifest, 'factor-activity', require_amount=True)

    def test_asof_requires_amount_only_for_the_actual_research_window(self):
        for row in self.rows:
            if row['date'] == '2025-01-07':
                row['amount'] = ''
        self.write_source()
        self.bind_request()
        self.request.update(requestedAsOf='2025-01-06', requireAmount=True)
        self.assertEqual(self.run_import()['state'], 'succeeded')
        _, manifest = self.archive()
        frame, _, _ = load_research_snapshot(self.root, manifest, 'factor-activity', require_amount=True)
        self.assertFalse(frame.amount.isna().any())

    def test_origin_source_counts_must_be_integer_facts(self):
        self.run_import()
        folder, manifest = self.archive()
        manifest['origin']['sourceCounts'] = {'sina.daily.qfq': 2.0}
        (folder / 'manifest.json').write_bytes(canonical(manifest))
        with self.assertRaisesRegex(ValueError, '来源|证据|数量'):
            load_research_snapshot(self.root, manifest, 'factor-activity')

    def test_extra_csv_cells_are_rejected_instead_of_dropped_as_an_index(self):
        lines = self.source.read_text().splitlines()
        self.source.write_text('\n'.join([lines[0], *['discarded,' + row for row in lines[1:]]]) + '\n')
        self.bind_request()
        with self.assertRaisesRegex(ValueError, '字段|CSV|日线'):
            self.run_import()
        self.assertFalse((self.job / 'candidate').exists())
