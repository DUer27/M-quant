import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import tencent_daily_history as tx


def bar(day, close='9.8'):
    return [f'2026-12-{day:02}', '10', close, '10', '9', '3200']


def response(*rows):
    result = Mock()
    result.json.return_value = {'code': 0, 'data': {'sz000651': {'qfqday': list(rows)}}}
    return result


@patch.object(tx, 'PAGE_SIZE', 3)
class TencentHistory(unittest.TestCase):
    def fetch(self, *replies):
        self.session = Mock()
        self.session.get.side_effect = replies
        return tx.tencent_daily_rows(self.session, 'sz000651', '2026-12-01', '2026-12-07', 5, {})

    def test_multiple_full_pages_with_checked_overlap(self):
        saved = self.fetch(response(bar(3), bar(4), bar(7)), response(bar(1), bar(2), bar(3, '9.800')))
        self.assertEqual(saved, [bar(i) for i in (1, 2, 3, 4, 7)])
        self.session.wait_for_daily_page.assert_called_once_with('tencent')
        self.assertEqual(self.session.get.call_args.kwargs['params']['param'],
                         'sz000651,day,2026-12-01,2026-12-03,3,qfq')

    def test_short_response_stops_and_does_not_invent_early_bars(self):
        self.assertEqual(self.fetch(response(bar(4), bar(7))), [bar(4), bar(7)])
        self.assertEqual(self.session.get.call_count, 1)
        self.assertEqual(self.fetch(response()), [])

    @patch.object(tx, '_use_latest_close', return_value=True)
    def test_latest_close_may_follow_a_full_page_but_historical_pages_stay_bounded(self, _):
        rows = self.fetch(response(bar(2), bar(3), bar(4), bar(7)), response(bar(1), bar(2)))
        self.assertEqual(rows, [bar(i) for i in (1, 2, 3, 4, 7)])
        self.assertEqual([call.kwargs['params']['param'] for call in self.session.get.call_args_list],
                         ['sz000651,day,2026-12-01,,3,qfq', 'sz000651,day,2026-12-01,2026-12-02,3,qfq'])
        for reply in (response(bar(1), bar(2), bar(3), bar(4)), response(bar(7), bar(8)),
                      response(bar(1), bar(2), bar(3), bar(4), bar(7))):
            with self.assertRaises(ValueError):
                self.fetch(reply)

    def test_only_the_same_day_after_close_uses_an_open_ended_request(self):
        from datetime import datetime
        with patch.object(tx, 'datetime') as clock:
            clock.now.return_value = datetime(2026, 12, 17, 14, 59)
            self.assertFalse(tx._use_latest_close('2026-12-17'))
            clock.now.return_value = datetime(2026, 12, 17, 16, 31)
            self.assertTrue(tx._use_latest_close('2026-12-17'))
            self.assertFalse(tx._use_latest_close('2026-12-16'))

    def test_malformed_status_wrong_security_and_unadjusted_prices_are_rejected(self):
        data = {'sz000651': {'qfqday': [bar(7)]}}
        for payload in ({'code': -1, 'data': data}, {'data': data},
                        {'code': 0, 'data': {'sz000001': {'qfqday': [bar(7)]}}},
                        {'code': 0, 'data': {'sz000651': {'day': [bar(7)]}}},
                        {'code': 0, 'data': {'sz000651': {'qfqday': [], 'day': [bar(7)]}}}):
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                reply = response()
                reply.json.return_value = payload
                self.fetch(reply)

    def test_inconsistent_or_missing_overlap_never_publishes_partial_history(self):
        for reply in (response(), response(bar(2)), response(bar(2), bar(3, '9.9')),
                      response(bar(3), bar(3)), response(bar(2), bar(4))):
            with self.assertRaises(ValueError):
                self.fetch(response(bar(3), bar(4), bar(7)), reply)

    def test_page_limit_and_request_denial_stop_immediately(self):
        with patch.object(tx, 'MAX_PAGES', 1), self.assertRaisesRegex(ValueError, '上限'):
            self.fetch(response(bar(3), bar(4), bar(7)))
        denied = response()
        denied.raise_for_status.side_effect = requests.HTTPError('429')
        with self.assertRaises(requests.HTTPError):
            self.fetch(response(bar(3), bar(4), bar(7)), denied)
        self.assertEqual(self.session.get.call_count, 2)
