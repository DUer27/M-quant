import unittest
from annual_completion_status import szse_intervals, stamp


def row(start='',end='',period='停牌'):
    return {'停牌时间':start,'复牌时间':end,'停牌期限':period}


class CompletionStatusTests(unittest.TestCase):
    def test_official_whole_day_halt_excludes_resume_open(self):
        actual=szse_intervals([row('2024-01-02 开市','2024-01-03 开市')])
        self.assertEqual([(x['start'],x['end']) for x in actual],[('2024-01-02','2024-01-02')])

    def test_intraday_halt_does_not_become_full_day(self):
        self.assertEqual(szse_intervals([row('2024-01-02 开市','2024-01-02 10:30:00')]),[])
        self.assertEqual(szse_intervals([row('2024-01-02 10:30:00','2024-01-02 14:57:00')]),[])

    def test_explicit_cancel_closes_long_halt(self):
        actual=szse_intervals([row('2023-01-03 开市'),row(end='2023-02-01 开市',period='取消停牌')])
        self.assertEqual(actual[0]['end'],'2023-01-31')

    def test_same_open_cancellation_means_no_halt(self):
        self.assertEqual(szse_intervals([row('2023-01-03 开市'),row(end='2023-01-03 开市',period='取消停牌')]),[])

    def test_old_unclosed_halt_not_extended_over_observed_trades(self):
        actual=szse_intervals([row('2017-07-19 开市'),row(end='2023-06-01 开市',period='取消停牌')],['2021-01-04'])
        self.assertEqual(actual[0]['end'],'2017-07-19')

    def test_current_official_halt_persists_without_resume_or_later_trades(self):
        actual=szse_intervals([row('2025-12-22 开市')],['2025-12-19'])
        self.assertEqual(actual[0]['end'],'2025-12-31')

    def test_no_official_event_cannot_create_suspension(self):
        self.assertEqual(szse_intervals([],[]),[])
        self.assertEqual(szse_intervals([row(end='2025-12-22 开市',period='取消停牌')]),[])

    def test_dates_require_iso_and_market_open_is_explicit(self):
        self.assertEqual(stamp('2023-01-03 开市'),('2023-01-03','09:30:00'))
        self.assertIsNone(stamp('另行公告'))
        with self.assertRaises(ValueError):
            stamp('2023-02-30 开市')


if __name__=='__main__':
    unittest.main()
