import unittest
from annual_completion_status import szse_intervals, stamp
from annual_completion_listing_notices import listing_dates
from annual_completion_market_rules import tick,price_limits,execution_limits,limit_violations
from annual_completion_economics import profile
from annual_completion_issuer_pdfs import economic_cash_evidence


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


class IssuerListingTests(unittest.TestCase):
    def test_explicit_listing_date_is_read_from_issuer_sentence(self):
        result,_=listing_dates('本次所转的无限售条件流通股的起始交易日为2023年6月1日。','2023-06-01','2023-05-31')
        self.assertEqual(result,'2023-06-01')

    def test_a_and_b_share_dates_are_not_mixed(self):
        text='本次A股所转的无限售流通股的起始交易日为2023年6月1日；B股所转的可流通股份起始交易日为2023年6月6日。'
        result,_=listing_dates(text,'2023-06-01','2023-05-31')
        self.assertEqual(result,'2023-06-01')

    def test_shanghai_three_date_table(self):
        text='股权登记日 除权除息日 新增无限售条件流通股份上市日\n2023/5/17 2023/5/18 2023/5/19'
        result,_=listing_dates(text,'2023-05-18','2023-05-17')
        self.assertEqual(result,'2023-05-19')

    def test_adjacent_single_digit_table_dates_do_not_merge(self):
        text='新增无限售条件流通股份上市日 现金红利发放日 A股 2024/7/4 － 2024/7/5 2024/7/5 2024/7/5'
        result,_=listing_dates(text,'2024-07-05','2024-07-04')
        self.assertEqual(result,'2024-07-05')

    def test_pdf_word_wrapping_does_not_hide_explicit_date(self):
        text='本次转增的无限售条件流通股的起始\n交易日为2024年6月\n7日。'
        result,_=listing_dates(text,'2024-06-07','2024-06-06')
        self.assertEqual(result,'2024-06-07')

    def test_ex_date_alone_cannot_become_listing_date(self):
        result,_=listing_dates('本次除权除息日为2023年6月1日。公司股票于2021年上市。','2023-06-01','2023-05-31')
        self.assertIsNone(result)


class CompletionEconomicsTests(unittest.TestCase):
    def test_per_ten_share_profile_keeps_separate_cash_and_share_rights(self):
        from decimal import Decimal
        self.assertEqual(profile('10送5转2派30.7元'),{'cash':Decimal('3.07'),'bonus':Decimal('.5'),'reserve':Decimal('.2')})
        with self.assertRaises(ValueError):
            profile('10派2.8元(中小股东10派3.158元)')

    def test_issuer_cash_evidence_does_not_use_after_tax_payment(self):
        self.assertTrue(economic_cash_evidence('向全体股东每10股派0.65元人民币现金（含税）','0.065')['matchesExpected'])
        self.assertFalse(economic_cash_evidence('扣税后每10股派0.65元人民币现金（含税）','0.065')['matchesExpected'])

    def test_half_cent_reference_noise_does_not_change_limit_price(self):
        self.assertEqual(tick(24.874999999991),24.88)
        self.assertEqual(price_limits(tick(24.874999999991),'.2'),(29.86,19.9))
        self.assertEqual(price_limits('.01','.1'),(.02,.01))

    def test_only_verified_delisting_first_session_removes_limits(self):
        stock={'code':'002089','exchange':'sz','listed_date':'2006-11-30'}
        phase={'announcedStart':'2024-03-26','firstTradingDate':'2024-03-26','source':'synthetic-test-only'}
        first=execution_limits(stock,'2024-03-26','0',4000,.78,phase)
        self.assertEqual(first['limitStatus'],'unlimited')
        later=execution_limits(stock,'2024-03-27','0',4001,.24,phase)
        self.assertEqual(later['limitStatus'],'limited')
        self.assertTrue(limit_violations({'tradestatus':'1','open':.4,'high':.4,'low':.2,'close':.2,**later}))

    def test_two_conflicting_a_share_listing_dates_remain_unknown(self):
        text='本次A股所转股份起始交易日为2023年6月1日。本次新增无限售条件流通股份上市日为2023年6月2日。'
        result,_=listing_dates(text,'2023-06-01','2023-05-31')
        self.assertIsNone(result)


if __name__=='__main__':
    unittest.main()
