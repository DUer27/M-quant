import unittest
from annual_sh_st_parse import parse_text
from annual_sh_st_intervals import reconstruct
from annual_st_listing_parse import parse_listing
from annual_status_events import state_at

class ShanghaiStParsingTests(unittest.TestCase):
    def parse(self,text,title='关于实施其他风险警示的公告',kind='risk_state_candidate',published='2023-05-31'):
        return parse_text(text,'600382',published,title,kind)

    def test_withdrawal_uses_start_date_not_suspension_or_publication(self):
        r=self.parse('证券代码：600382  证券简称：ST广珠  公告编号：1\n撤销其他风险警示的起始日为2023年6月1日。股票简称由“ST广珠”变更为“广东明珠”。股票将于2023年5月31日停牌一天，并于2023年6月1日开市起复牌并撤销其他风险警示。','关于撤销其他风险警示暨停牌的公告')
        self.assertEqual(r['status'],'verified_transition');self.assertEqual(r['effectiveDate'],'2023-06-01');self.assertEqual(r['afterIsST'],'0')

    def test_st_to_star_st_remains_risk_warning(self):
        r=self.parse('证券代码：600382  证券简称：ST广珠  公告编号：1\n实施退市风险警示的起始日：2023年6月1日。股票简称由“ST广珠”变更为“∗ST广珠”。')
        self.assertEqual(r['afterIsST'],'1');self.assertTrue(r['delistingRiskAfter']);self.assertIsNone(r['otherRiskAfter'])

    def test_partial_withdrawal_is_not_normal(self):
        r=self.parse('证券代码：600382  证券简称：*ST广珠  公告编号：1\n撤销退市风险警示的起始日：2023年6月1日。股票简称由“*ST广珠”变更为“ST广珠”。','关于撤销退市风险警示并继续实施其他风险警示的公告')
        self.assertEqual(r['afterIsST'],'1');self.assertFalse(r['delistingRiskAfter']);self.assertTrue(r['otherRiskAfter'])

    def test_progress_does_not_become_implementation(self):
        r=self.parse('证券代码：600382  证券简称：ST广珠  公告编号：1\n公司于2022年4月1日被实施其他风险警示。','关于实施其他风险警示事项的进展公告','non_effective_risk_notice')
        self.assertIsNone(r['effectiveDate']);self.assertEqual(r['status'],'needs_review')

    def test_continuation_never_fabricates_effective_date(self):
        r=self.parse('证券代码：600382  证券简称：ST广珠  公告编号：1\n公司继续被实施其他风险警示。','关于继续被实施其他风险警示的公告')
        self.assertEqual(r['status'],'verified_continuation');self.assertIsNone(r['effectiveDate']);self.assertEqual(r['afterIsST'],'1')

    def test_ambiguous_dates_are_not_resolved_silently(self):
        r=self.parse('证券代码：600382  证券简称：广珠  公告编号：1\n实施其他风险警示的起始日：2023年6月1日。实施其他风险警示的起始日：2023年6月2日。股票简称由“广珠”变更为“ST广珠”。')
        self.assertEqual(r['status'],'needs_review');self.assertIn('multiple_effective_dates',r['issues'])

    def test_wrong_pdf_security_is_rejected(self):
        r=self.parse('证券代码：600001  证券简称：ST股票\n撤销其他风险警示的起始日：2023年6月1日。股票简称由“ST股票”变更为“股票”。')
        self.assertEqual(r['status'],'needs_review')

    def test_delisting_phase_is_explicit_and_never_called_normal(self):
        r=self.parse('证券代码：600382  证券简称：*ST广珠  公告编号：1\n退市整理期的交易起始日为2023年6月1日。\n公司股票将进入退市整理期。\n证券简称：退市广珠\n涨跌幅限制另行说明。','关于公司股票进入退市整理期交易的公告','delisting_phase_candidate')
        self.assertEqual(r['status'],'verified_transition');self.assertEqual(r['tradingPhase'],'delisting_consolidation');self.assertEqual(r['afterIsST'],'0')

    def test_company_full_name_never_substitutes_for_ticker_short_name(self):
        r=self.parse('证券代码：600382  证券简称：老简称  公告编号：1\n证券简称变更日期：2023年6月1日。公司名称由“老公司股份有限公司”变更为“新公司股份有限公司”，证券简称由“老简称”变更为“新简称”。','关于变更证券简称的实施公告','name_change_candidate')
        self.assertEqual(r['beforeName'],'老简称');self.assertEqual(r['afterName'],'新简称')

    def test_listing_code_keeps_page_and_list_number_boundaries(self):
        r=parse_listing('股票简称：中重科技\n股票代码：603135\n4、首次公开发行后总股本。公司股票将于2023年4月10日在上海证券交易所上市。','603135','2023-04-10')
        self.assertFalse(r['issues']);self.assertEqual(r['isST'],'0')

    def test_seven_digit_number_is_not_a_security_code(self):
        r=parse_listing('股票简称：中重科技\n股票代码：6031354\n股票将于2023年4月10日上市。','603135','2023-04-10')
        self.assertIn('listing_code_not_verified',r['issues'])

class ShanghaiStIntervalTests(unittest.TestCase):
    def fixture(self,final='1'):
        anchors=[{'date':'2022-12-30','isST':'0','name':'公司','sourceId':'base'},{'date':'2023-12-29','isST':final,'name':'ST公司' if final=='1' else '公司','sourceId':'end'}]
        event={'announcementId':'formal','effectiveDate':'2023-05-05','beforeIsST':'0','afterIsST':'1','afterName':'ST公司','tradingPhase':None}
        return anchors,event,{'2022-12-30','2023-01-03','2023-05-05','2023-12-29'}

    def test_effective_day_switch_and_duplicate_event(self):
        anchors,event,calendar=self.fixture();rows,issues=reconstruct('600000','2022-12-30','2023-12-29',anchors,[event,event],[],calendar)
        self.assertFalse(issues);self.assertEqual(state_at(rows,'2023-05-04')['isST'],'0');self.assertEqual(state_at(rows,'2023-05-05')['isST'],'1')

    def test_conflicting_year_end_does_not_fill_intermediate_days(self):
        anchors,event,calendar=self.fixture('0');rows,issues=reconstruct('600000','2022-12-30','2023-12-29',anchors,[event],[],calendar)
        self.assertTrue(issues);self.assertIsNone(state_at(rows,'2023-05-05'));self.assertEqual(state_at(rows,'2023-12-29')['isST'],'0')

    def test_unresolved_announcement_never_defaults_to_normal(self):
        anchors,event,calendar=self.fixture();pending=[{'announcementId':'unknown','publishedDate':'2023-02-01'}];rows,issues=reconstruct('600000','2022-12-30','2023-12-29',anchors,[event],pending,calendar)
        self.assertTrue(issues);self.assertIsNone(state_at(rows,'2023-03-01'))

    def test_missing_origin_does_not_backfill_before_first_verified_anchor(self):
        anchors,event,calendar=self.fixture();rows,issues=reconstruct('600000','2022-12-30','2023-12-29',anchors[1:],[],[],calendar)
        self.assertTrue(issues);self.assertIsNone(state_at(rows,'2023-01-03'))

if __name__=='__main__':unittest.main()
