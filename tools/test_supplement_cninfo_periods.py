import unittest

from reconcile_cninfo_cover_versions import classify
from supplement_cninfo_periods import period_hint, reject


class SupplementalReports(unittest.TestCase):
    def test_period_candidates_include_abbreviations_and_no_year_titles(self):
        for title, day, expected in [
            ('民生银行2021年半年度A股报告（全文）', '2021-08-28', '2021Q2'),
            ('中国石化2021年半年报', '2021-08-30', '2021Q2'),
            ('中国平安2023年中期报告', '2023-08-30', '2023Q2'),
            ('一季度报告全文', '2021-04-30', '2021Q1'),
            ('半年度报告全文', '2022-08-23', '2022Q2'),
            ('锦江酒店年报', '2024-04-02', '2023Q4'),
            ('2025年三季度报告（更新前）', '2025-10-31', '2025Q3'),
        ]:
            self.assertEqual(period_hint(title, day), expected)

    def test_no_revised_or_abridged_replacement(self):
        for suffix in ('摘要', '（英文版）', '（更新后）', '（修订版）', '（更正）', '（补充）'):
            self.assertIsNone(period_hint('2023年半年度报告' + suffix, '2023-08-31'))
        row = dict(title='2023年半年度报告', code='600001', period='2023Q2', announcementId='1',
                   reason='missing_period', cover='2023年半年度报告全文', sha256='hash')
        self.assertIsNone(reject(row))
        self.assertEqual(reject(dict(row,title='2023年半年度报告（已取消）')), 'cancelled_original_unverified_availability')
        self.assertEqual(reject(dict(row,cover='2023年半年度报告摘要')), 'summary_with_ambiguous_title')
        self.assertEqual(reject(dict(row,cover='2022年半年度报告全文')), 'period_not_confirmed_by_cover')

    def test_bank_subsidiary_cannot_substitute_group_report(self):
        row = dict(title='2023年第一季度报告', period='2023Q1', reason='wrong_issuer', code='601318',
                   announcementId='2', cover='平安银行股份有限公司2023年第一季度报告')
        self.assertEqual(reject(row), 'wrong_issuer')
        self.assertIsNone(reject(dict(row,cover='证券代码：601318 中国平安2023年第一季度报告')))

    def test_explicit_summary_evidence_in_either_order(self):
        full = dict(pageCount=231,cover='公司2023年半年度报告')
        summary = dict(pageCount=9,cover='公司2023年半年度报告摘要')
        for pair in ([full,summary],[summary,full]):
            self.assertEqual(classify(pair), (full,summary,'explicit_summary_or_body'))
        self.assertIsNone(classify([full,dict(pageCount=9,cover='公司2023年半年度报告')]))
        self.assertIsNone(classify([full,dict(pageCount=290,cover='公司2023年半年度报告摘要')]))
        self.assertIsNone(classify([full,dict(pageCount=9,cover='')]))


if __name__ == '__main__':
    unittest.main()
