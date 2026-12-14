import unittest

from extract_original_financial_tables import parse_pages


class OriginalTableExtractionTest(unittest.TestCase):
    def test_combined_company_table_requires_explicit_consolidated_column_order(self):
        page = '''合并及公司资产负债表
单位：人民币千元
                     2025年3月31日  2024年12月31日  2025年3月31日  2024年12月31日
                     合并          合并            公司          公司
资产总计                     100               90            70              60
负债合计                      60               55            40              35
股东权益合计                  40               35            30              25
'''
        result = parse_pages([page], 2025, 1)['items']
        self.assertEqual(result['total_assets']['value'], 100000)
        self.assertEqual(result['total_assets']['comparisonValue'], 90000)
        reversed_order = page.replace('合并          合并            公司          公司', '公司          公司            合并          合并')
        self.assertFalse(parse_pages([reversed_order], 2025, 1)['items'])

    def test_units_note_columns_and_parent_tables(self):
        pages = ['''合并资产负债表
2025年6月30日
金额单位均为人民币百万元
                               附注     2025年6月30日        2024年12月31日
资产总计                          40           100                 90
负债合计                          63            60                 55
股东权益合计                      72            40                 35
银行资产负债表
2025年6月30日
金额单位均为人民币百万元
                                        2025年6月30日        2024年12月31日
资产总计                                      80                 70
负债合计                                      55                 45
股东权益合计                                  25                 25
''']
        result = parse_pages(pages, 2025, 2)
        self.assertEqual(result['items']['total_assets']['value'], 100000000)
        self.assertEqual(result['items']['total_equity']['value'], 40000000)
        self.assertFalse(result['conflictingItems'])

    def test_four_quarter_columns_use_cumulative_and_preserve_explicit_quarter(self):
        pages = ['''合并利润表
单位：人民币元
                     2025年7-9月  2024年7-9月  2025年1-9月  2024年1-9月
营业总收入                   200         150         500         400
净利润                      (20)        (30)         100          80
母公司利润表
''']
        result = parse_pages(pages, 2025, 3)
        self.assertEqual(result['items']['total_net_profit']['value'], 100)
        self.assertEqual(result['items']['total_net_profit']['explicitQuarterValue'], -20)

    def test_unknown_units_or_conflicting_statements_do_not_become_values(self):
        page = '''合并资产负债表
2025年6月30日
                  2025年6月30日      2024年12月31日
资产总计                      100                     90
'''
        self.assertEqual(parse_pages([page], 2025, 2)['items'], {})


if __name__ == '__main__':
    unittest.main()
