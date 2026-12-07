import copy
import json
import tempfile
import unittest
from datetime import datetime
from pathlib import Path

from unified_daily_update import (TZ, DailyUpdate, advance_stage, expand_stage, board, closed_target, combine,
                                 load_index, merge_rows, parse_sina, parse_tx,
                                 select_stocks, stage_for)
from unified_daily_update import pending_receipt_entry, sha, encode


def row(d='2026-12-04', **extras):
    return dict(d=d, o=10, c=10, h=11, l=9, volume_shares=1000, **extras)


class DailyTests(unittest.TestCase):
    def test_verified_pending_overlay_recovers_before_batch_index_and_rejects_corruption(self):
        with tempfile.TemporaryDirectory() as temporary:
            folder = Path(temporary); (folder / 'overlays').mkdir()
            overlay = dict(schema='mquant.daily-update-overlay.v1', code='000001', base_sha256='base', checked_through='2026-12-04',
                           adjust='none', volume_unit='shares', amount_unit='yuan', rows=[row()])
            payload = encode(overlay); digest = sha(payload); path = folder / f'overlays/000001.{digest}.json'; path.write_bytes(payload)
            receipt = dict(code='000001', state='fresh', fingerprint={'base': 'base', 'overlay': digest}, rows=1, data_date='2026-12-04')
            self.assertEqual(pending_receipt_entry(folder, '000001', '2026-12-04', 'base', receipt, [])['sha256'], digest)
            self.assertIsNone(pending_receipt_entry(folder, '000001', '2026-12-04', 'other', receipt, []))
            self.assertIsNone(pending_receipt_entry(folder, '000001', '2026-12-04', 'base', {**receipt, 'state': 'stale'}, []))
            with self.assertRaises(ValueError):
                pending_receipt_entry(folder, '000001', '2026-12-03', 'base', receipt, [])
            path.write_bytes(payload + b' ')
            with self.assertRaises(ValueError):
                pending_receipt_entry(folder, '000001', '2026-12-04', 'base', receipt, [])

    def test_closed_dates_and_calendar_exhaustion(self):
        dates = {'2026-12-03', '2026-12-04', '2026-12-07'}
        self.assertEqual(closed_target(dates, datetime(2026, 12, 4, 15, tzinfo=TZ)), '2026-12-03')
        self.assertEqual(closed_target(dates, datetime(2026, 12, 4, 17, tzinfo=TZ)), '2026-12-04')
        self.assertEqual(closed_target(dates, datetime(2026, 12, 5, tzinfo=TZ)), '2026-12-04')
        with self.assertRaises(ValueError):
            closed_target({'2026-12-04'}, datetime(2026, 12, 5, tzinfo=TZ))

    def test_distinct_dates_retry_recovery_and_promotion(self):
        stages = [50, 100, 0]; state = {}
        for d in ('2026-12-01', '2026-12-02', '2026-12-03'):
            state = advance_stage(state, d, 0, True, stages)
            again = advance_stage(state, d, 0, True, stages)
            self.assertEqual(state, again)
        self.assertEqual(stage_for(state, '2026-12-03', stages), (0, 50))
        self.assertEqual(stage_for(state, '2026-12-04', stages), (1, 100))
        failed = advance_stage(state, '2026-12-04', 1, False, stages)
        self.assertEqual(advance_stage(failed, '2026-12-04', 1, True, stages)['successful_days'], 1)

    def test_nested_representative_pool(self):
        stocks = [dict(code=f'{prefix}{i:03}', daily=i < 5) for prefix in ('600', '000', '300', '688', '920') for i in range(30)]
        first, second = select_stocks(stocks, 50), select_stocks(stocks, 100)
        self.assertEqual(first, second[:50]); self.assertEqual(len({board(s['code']) for s in first}), 5)
        self.assertEqual(len({s['code'] for s in second}), 100)

    def test_explicit_expansion_requires_a_completed_current_scope_and_counts_the_new_stage_separately(self):
        stages = [50, 100, 500, 0]
        rollout = {'stage_index': 0, 'successful_days': 1, 'last_counted_date': '2026-12-04', 'last_counted_passed': True}
        previous = dict(state='ready', checked_date='2026-12-04', scope_complete=True, stage_index=0,
                        stage_size=50, universe_total=5582, universe_review={'complete': True})
        promoted = expand_stage(rollout, previous, '2026-12-04', stages, '2026-12-05T18:00:00+08:00')
        self.assertEqual(stage_for(promoted, '2026-12-04', stages), (1, 100))
        self.assertEqual(advance_stage(promoted, '2026-12-04', 1, True, stages)['successful_days'], 1)
        self.assertEqual(promoted['manual_expansions'][0]['to_size'], 100)
        self.assertEqual(rollout['stage_index'], 0)
        for change in [dict(scope_complete=False), dict(checked_date='2026-12-03'), dict(universe_review={}), dict(stage_index=1), dict(universe_total=50)]:
            with self.assertRaises(ValueError):
                expand_stage(rollout, {**previous, **change}, '2026-12-04', stages, 'time')

    def test_tencent_units_and_invalid_amount(self):
        def source(code, volume):
            prefix = 'sh' if code.startswith('6') else 'sz'
            return json.dumps({'data': {prefix + code: {'day': [['2026-12-04', '10', '10', '11', '9', str(volume), {}, '1', '1', '0', '0']]}}}).encode()
        for code, volume in [('000001', 10), ('688981', 1000)]:
            rows, _ = parse_tx(source(code, volume), code, '2026-12-04', {'2026-12-04'})
            self.assertEqual(rows['2026-12-04']['volume_shares'], 1000)
            self.assertEqual(rows['2026-12-04']['amount'], 10000)
            self.assertNotIn('afterHoursAmount', rows['2026-12-04'])
        with self.assertRaises(ValueError):
            parse_tx(source('000001', 10000), '000001', '2026-12-04', {'2026-12-04'})

    def test_sina_explicit_zero_and_missing_remain_distinct(self):
        payload = [dict(d='2026-12-04', o='10', c='10', h='11', l='9', v='1000', pv='0', pa='0')]
        parsed, _ = parse_sina(json.dumps(payload).encode(), '2026-12-04', {'2026-12-04'})
        self.assertEqual(parsed['2026-12-04']['afterHoursAmount'], 0)
        del payload[0]['pa']
        parsed, _ = parse_sina(json.dumps(payload).encode(), '2026-12-04', {'2026-12-04'})
        self.assertNotIn('afterHoursAmount', parsed['2026-12-04'])

    def test_preserves_known_values_unique_dates_and_conflicts(self):
        base = [row('2026-12-03', amount=10000)]
        original = copy.deepcopy(base)
        incoming = {'2026-12-03': row('2026-12-03', amount=9999, turnoverRate=2), '2026-12-04': row(amount=10000)}
        changed, merged, conflicts = merge_rows(base, [], incoming)
        self.assertEqual(base, original); self.assertEqual(merged['2026-12-03']['amount'], 10000)
        self.assertEqual(merged['2026-12-03']['turnoverRate'], 2)
        self.assertEqual(merged['2026-12-04']['change_pct'], 0)
        again, merged_again, _ = merge_rows(base, changed, incoming)
        self.assertEqual(changed, again); self.assertEqual(merged, merged_again); self.assertFalse(conflicts)
        bad = row(); bad['c'] = 10.5
        self.assertTrue(combine({'2026-12-04': row()}, {'2026-12-04': bad}, '2026-12-04', '2026-12-04')[1])
        self.assertTrue(merge_rows([row()], [], {'2026-12-04': bad})[2])

    def test_index_rejects_traversal(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            (path / 'index.json').write_text(json.dumps({'schema': 'mquant.daily-update-index.v1', 'codes': {'000001': {'file': '../bad', 'sha256': 'a' * 64}}}))
            with self.assertRaises(ValueError):
                load_index(path)

    def test_publishes_recoverable_increment_and_retries_without_double_count(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            def save(name, data):
                path = root / name; path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(json.dumps(data), encoding='utf-8')
            save('platform/quant-factor-platform/config/all-market-data.json', {'enabled': True, 'stage_sizes': [1, 2], 'refresh_universe': False, 'successful_days_per_stage': 3})
            stocks = [{'code': code, 'name': '测试' + code} for code in ['000001', '000002']]
            save('platform/quant-factor-platform/config/stock-library.json', {'version': 1, 'stocks': stocks})
            save('outputs/live-market-data/all-market-daily/universe.json', {'checked_date': '2026-12-04', 'stocks': stocks, 'complete': True})
            save('outputs/live-market-data/calendar.json', {'dates': ['2026-12-03', '2026-12-04', '2026-12-07']})
            original = {'rows': [row('2026-12-03', amount=10000)], 'target_start': '2026-12-01'}
            save('outputs/live-market-data/unified-history/000001.json', original)
            base_path = root / 'outputs/live-market-data/unified-history/000001.json'
            before = base_path.read_bytes()
            class Source:
                requests = 0
                def get(self, url, params):
                    self.requests += 1
                    if 'qq.com' in url:
                        return json.dumps({'data': {params['param'].split(',')[0]: {'day': [[d, '10', '10', '11', '9', '10', {}, '1', '1'] for d in ('2026-12-03', '2026-12-04')]}}}).encode()
                    return json.dumps([dict(d=d, o='10', c='10', h='11', l='9', v='1000', pv='0', pa='0') for d in ('2026-12-03', '2026-12-04')]).encode()
            now = datetime(2026, 12, 4, 19, tzinfo=TZ)
            first = DailyUpdate(root, now=now); first.http = Source(); status = first.run()
            self.assertTrue(status['scope_complete']); self.assertEqual(status['added_bars'], 1)
            self.assertEqual(status['paper_publication']['stocks'], 1)
            publication = json.loads((root / 'outputs/live-market-data/paper-market/daily-records.json').read_bytes())
            self.assertEqual(publication['last_codes'], ['000001'])
            self.assertEqual(publication['codes']['000001']['rows'], 2)
            self.assertEqual(publication['codes']['000001']['checked_through'], '2026-12-04')
            self.assertEqual(base_path.read_bytes(), before)
            index = load_index(root / 'outputs/live-market-data/daily-updates')
            overlay = json.loads((root / 'outputs/live-market-data/daily-updates' / index['codes']['000001']['file']).read_bytes())
            self.assertEqual(len(overlay['rows']), 2)
            self.assertEqual(overlay['rows'][1]['change_pct'], 0)
            self.assertEqual(overlay['rows'][1]['afterHoursAmount'], 0)
            second = DailyUpdate(root, now=now); second.http = Source(); retried = second.run()
            self.assertEqual(retried['requests'], 0); self.assertEqual(retried['added_bars'], 0)
            self.assertEqual(retried['successful_days'], 1)
            auto = DailyUpdate(root, now=now, automatic=True)
            self.assertEqual(auto.run()['state'], 'skipped')
            self.assertEqual(base_path.read_bytes(), before)
            expanded = DailyUpdate(root, now=now, expand=True); expanded.http = Source(); larger = expanded.run()
            self.assertTrue(larger['scope_complete']); self.assertEqual(larger['stage_size'], 2)
            self.assertEqual(larger['coverage']['fresh'], 2); self.assertEqual(larger['requests'], 2)
            self.assertEqual(larger['successful_days'], 1)
            self.assertEqual(larger['paper_publication']['stocks'], 2)
            publication = json.loads((root / 'outputs/live-market-data/paper-market/daily-records.json').read_bytes())
            self.assertEqual(set(publication['codes']), {'000001', '000002'})
            self.assertEqual(publication['codes']['000002']['run_id'], larger['run_id'])
            self.assertEqual(publication['codes']['000001']['fingerprint']['base'],
                             __import__('hashlib').sha256(before).hexdigest())
            self.assertEqual(base_path.read_bytes(), before)
            self.assertEqual(DailyUpdate(root, now=now, automatic=True).run()['state'], 'skipped')


if __name__ == '__main__':
    unittest.main()
