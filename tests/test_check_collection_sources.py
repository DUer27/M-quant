"""Synthetic provider responses only. No calls to live sources or project output files."""
import json
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import Mock, patch

import pandas as pd
import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import check_collection_sources as sources


DAY = '2026-12-17'
PREVIOUS = '2026-12-16'


def china_time(clock, day=DAY):
    return datetime.fromisoformat(f'{day}T{clock}').replace(tzinfo=sources.CHINA)


def quote_feed(*times):
    return {'data': [{'source_time': stamp.isoformat()} for stamp in times]}


class SourceCheckTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.runtime = self.root / 'outputs/live-market-data'
        config = self.root / 'platform/quant-factor-platform/config'
        self.library = config / 'stock-library.json'
        sources.atomic_json(config / 'market-data.json', {'completed_bar_after': '16:30'})
        sources.atomic_json(self.library, {'version': 7, 'stocks': [
            {'priority': 2, 'code': '600000', 'daily': True, 'quote': True, 'minute': False},
            {'priority': 1, 'code': '000001', 'daily': True, 'quote': True, 'minute': True}]})
        sources.atomic_json(self.runtime / 'calendar.json', {'dates': [PREVIOUS, DAY]})
        self.now = china_time('16:05')
        self.clock = self.mock(sources.time, 'time', return_value=self.now.timestamp())
        self.mock(sources.time, 'sleep')
        self.calendar = self.mock(sources, 'load_calendar', side_effect=OSError('offline'))
        self.daily = self.mock(sources, 'fetch_source', return_value=pd.DataFrame([{
            'code': '000001', 'adjust': 'qfq', 'date': PREVIOUS, 'open': 5,
            'close': 5, 'low': 4, 'high': 6, 'volume': 100}]))
        self.quotes = self.mock(sources, 'fetch_provider', side_effect=lambda provider, codes:
                                quote_feed(*(china_time('15:00') for _ in codes)))
        minute = Mock(text='= ([{"day":"2026-12-17 15:00","open":5,"close":5,'
                           '"low":4,"high":6,"volume":100,"amount":500}]);')
        minute.json.return_value = {'data': {'code': '000001', 'trends': [
            '2026-12-17 15:00,5,5,6,4,1,500,5']}}
        self.minute = self.mock(requests.Session, 'get', return_value=minute)

    def mock(self, obj, name, **kwargs):
        replacement = patch.object(obj, name, **kwargs)
        self.addCleanup(replacement.stop)
        return replacement.start()

    def check_sources(self):
        return sources.run(self.root, lambda: self.now)

    def test_quote_hours_and_exact_coverage(self):
        cases = [
            ('09:25', PREVIOUS, china_time('15:00', PREVIOUS), 'close'),
            ('10:00', DAY, china_time('09:59:45'), 'available'),
            ('10:00', DAY, china_time('09:59:44'), 'stale'),
            ('10:00', DAY, china_time('10:00:01'), 'stale'),
            ('12:30', DAY, china_time('11:30'), 'break'),
            ('13:01', DAY, china_time('11:30'), 'stale'),
            ('16:00', DAY, china_time('15:00', PREVIOUS), 'stale'),
            ('16:00', DAY, china_time('15:00'), 'close')]
        for clock, date, stamp, expected in cases:
            with self.subTest(clock=clock, stamp=stamp):
                result = sources.quote_summary(quote_feed(stamp), ['000001'], date, china_time(clock))
                self.assertEqual(result['state'], expected)
        partial = sources.quote_summary(quote_feed(china_time('15:00'), china_time('11:30')),
                                        ['000001', '600000'], DAY, self.now)
        self.assertEqual((partial['state'], partial['matched'], partial['total']), ('partial', 1, 2))

    def test_before_cutoff_real_validators_and_cached_receipt(self):
        report = self.check_sources()
        self.assertEqual((report['daily_date'], report['market_date']), (PREVIOUS, DAY))
        self.assertEqual((report['daily_code'], report['minute_code'], report['quote_count']),
                         ('000001', '000001', 2))
        self.assertEqual(report['library_version'], 7)
        states = {p: {k: item['state'] for k, item in checks.items()}
                  for p, checks in report['providers'].items()}
        self.assertEqual(states, {'sina': {'daily': 'available', 'minute': 'sample', 'quote': 'close'},
                                  'tencent': {'daily': 'available', 'quote': 'close'},
                                  'eastmoney': {'daily': 'available', 'minute': 'sample', 'quote': 'close'}})
        standby = report['providers']['eastmoney']['quote']
        self.assertEqual((standby['role'], standby['code'], standby['total'], standby['matched']),
                         ('standby', '000001', 1, 1))
        self.assertEqual(report, sources.read_json(self.runtime / 'source-check/latest.json'))
        self.assertEqual(self.check_sources(), report)
        self.assertEqual((self.daily.call_count, self.quotes.call_count, self.minute.call_count), (3, 3, 2))
        self.assertEqual({p.name for p in self.runtime.iterdir()}, {'calendar.json', 'source-check'})

    def test_after_cutoff_failures_do_not_contaminate_other_channels(self):
        self.now = china_time('16:30')
        limited = requests.Response()
        limited.status_code = 429
        limited.headers['Retry-After'] = '900'
        errors = {'sina': requests.Timeout('private details'), 'tencent': sources.DailySourceLag(PREVIOUS, DAY),
                  'eastmoney': requests.HTTPError(response=limited)}

        def fail(provider, *args):
            raise errors[provider]

        self.daily.side_effect = fail
        report = self.check_sources()
        checks = report['providers']
        self.assertEqual(report['daily_date'], DAY)
        self.assertEqual(checks['sina']['daily']['state'], 'timeout')
        self.assertEqual(checks['sina']['minute']['state'], 'sample')
        self.assertNotIn('private details', json.dumps(report))
        lag = checks['tencent']['daily']
        self.assertEqual((lag['state'], lag['latest'], lag['target']), ('lagging', PREVIOUS, DAY))
        self.assertEqual(checks['tencent']['quote']['state'], 'close')
        denied = checks['eastmoney']['daily']
        self.assertEqual((denied['state'], denied['http'], denied['blocked_until']),
                         ('limited', 429, self.clock.return_value + 900))
        self.clock.return_value += 61
        again = self.check_sources()['providers']
        self.assertEqual(again['eastmoney']['daily']['state'], 'cooldown')
        self.assertEqual(self.daily.call_count, 5)

    def test_existing_cooldown_and_quote_denial(self):
        until = self.clock.return_value + 600
        path = self.runtime / 'intraday-trial/quote-lane/provider-health.json'
        sources.atomic_json(path, {'tencent.quote': {'blocked_until': until}})
        self.quotes.side_effect = None
        self.quotes.return_value = {'error': 'denied', 'httpStatus': 403, 'retryAfterSec': 1}
        checks = self.check_sources()['providers']
        self.assertEqual(self.quotes.call_count, 2)
        self.quotes.assert_any_call('sina', ['000001', '600000'])
        self.quotes.assert_any_call('eastmoney', ['000001'])
        self.assertEqual(checks['eastmoney']['quote']['state'], 'limited')
        self.assertEqual(checks['eastmoney']['quote']['blocked_until'], self.clock.return_value + 300)
        self.assertEqual(checks['tencent']['quote']['state'], 'cooldown')
        self.assertEqual(checks['tencent']['daily']['state'], 'available')
        self.assertEqual(checks['sina']['quote']['state'], 'limited')
        self.assertEqual(checks['sina']['quote']['blocked_until'], self.clock.return_value + 300)
        self.assertEqual(sources.read_json(path), {'tencent.quote': {'blocked_until': until}})

    def test_standby_only_checks_first_simulation_symbol_in_selected_quote_pool(self):
        stocks = [{'priority': i, 'code': code, 'daily': False, 'minute': False, 'quote': i != 0}
                  for i, code in enumerate(('000001', '688001', '920001', '300001', '600036'))]
        sources.atomic_json(self.library, {'version': 8, 'stocks': stocks})
        first = self.check_sources()['providers']['eastmoney']['quote']
        self.quotes.assert_any_call('eastmoney', ['300001'])
        self.assertEqual((first['code'], first['count']), ('300001', 1))
        self.clock.return_value += 61
        self.quotes.reset_mock()
        sources.atomic_json(self.library, {'version': 9, 'stocks': stocks[:3]})
        second = self.check_sources()['providers']['eastmoney']['quote']
        self.assertEqual((second['state'], second['code']), ('unconfigured', None))
        self.assertEqual({call.args[0] for call in self.quotes.call_args_list}, {'sina', 'tencent'})

    def test_standby_disconnect_honors_hold_without_inventing_an_http_status(self):
        def disconnected(provider, codes):
            if provider == 'eastmoney':
                return {'error': 'ConnectionError: private details', 'retryAfterSec': 300, 'data': []}
            return quote_feed(*(china_time('15:00') for _ in codes))

        self.quotes.side_effect = disconnected
        first = self.check_sources()['providers']['eastmoney']['quote']
        self.assertEqual(first['state'], 'network')
        self.assertIsNone(first.get('http'))
        self.assertEqual(first['blocked_until'], self.clock.return_value + 300)
        self.assertNotIn('private details', json.dumps(first))
        self.clock.return_value += 61
        self.quotes.reset_mock()
        checks = self.check_sources()['providers']
        self.assertEqual(checks['eastmoney']['quote']['state'], 'cooldown')
        self.assertEqual(checks['eastmoney']['minute']['state'], 'sample')
        self.assertEqual({call.args[0] for call in self.quotes.call_args_list}, {'sina', 'tencent'})
        self.clock.return_value += 239
        self.assertEqual(self.check_sources()['providers']['eastmoney']['quote']['state'], 'network')
        self.quotes.assert_any_call('eastmoney', ['000001'])

    def test_no_calendar_does_not_invent_a_date(self):
        (self.runtime / 'calendar.json').unlink()
        report = self.check_sources()
        self.assertIsNone(report['daily_date'])
        self.assertIsNone(report['market_date'])
        self.daily.assert_not_called()
        for item in report['providers']['sina'].values():
            self.assertEqual(item['state'], 'calendar')

    def test_damaged_receipt_calendar_and_health_are_isolated(self):
        for filename in ('source-check/latest.json', 'calendar.json', 'intraday-trial/provider-health.json'):
            path = self.runtime / filename
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('bad-json', encoding='utf-8')
        report = self.check_sources()
        self.calendar.assert_called_once()
        self.assertIsNone(report['market_date'])
        self.assertEqual(report['providers']['sina']['minute']['state'], 'health_unknown')
        self.assertEqual(self.quotes.call_count, 3)
        self.minute.assert_not_called()

    def test_short_daily_series_and_minute_label_gap_remain_visible(self):
        self.now = china_time('16:31')
        self.daily.return_value.loc[0, 'date'] = DAY
        self.minute.return_value.json.return_value['data']['trends'].insert(0, '2026-12-17 14:57,5,5,6,4,1,500,5')
        checks = self.check_sources()['providers']['eastmoney']
        self.assertEqual(checks['daily']['state'], 'partial')
        self.assertEqual((checks['daily']['count'], checks['daily']['total']), (1, 2))
        self.assertEqual(checks['minute']['possible_gaps'], 2)

    def test_empty_library_does_not_fetch_default_symbols(self):
        sources.atomic_json(self.library, {'version': 8, 'stocks': []})
        report = self.check_sources()
        for checks in report['providers'].values():
            for item in checks.values():
                self.assertEqual(item['state'], 'unconfigured')
        self.daily.assert_not_called()
        self.quotes.assert_not_called()
        self.minute.assert_not_called()

    def test_last_good_time_does_not_promote_a_failed_observation(self):
        first = self.check_sources()
        self.minute.side_effect = requests.exceptions.ProxyError('private connection details')
        for _ in range(2):
            self.clock.return_value += 61
            minute = self.check_sources()['providers']['eastmoney']['minute']
            self.assertEqual(minute['state'], 'proxy')
            self.assertNotIn('latest', minute)
            self.assertEqual(minute['previous_success_at'], first['finished_at'])
        library = sources.read_json(self.library)
        sources.atomic_json(self.library, {**library, 'version': 8})
        self.clock.return_value += 61
        self.assertNotIn('previous_success_at', self.check_sources()['providers']['eastmoney']['minute'])
