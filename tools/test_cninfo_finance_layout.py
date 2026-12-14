import unittest

if __package__:
    from .cninfo_finance_layout import recover, not_applicable
else:
    from cninfo_finance_layout import recover, not_applicable


class FinancialLayoutTests(unittest.TestCase):
    def test_consolidated_bank_with_interleaved_q3(self):
        doc = {'10': '''合并利润表
货币单位：人民币百万元
2024年7至9月 2024年1至9月 2023年7至9月 2023年1至9月
营业收入 20 60 19 59
利息净收入 10 30 9 27
营业支出 (10) (30) (11) (31)
营业利润 10 30 8 28
净利润 7 24 7 23
净利润归属于：
母公司股东 6 22 6 21
少数股东 1 2 1 2'''}
        extra = recover(doc, '2024Q3', '601398', {})
        self.assertEqual(extra['parent_net_profit']['value'], 22e6)
        self.assertEqual(extra['total_net_profit']['value'], 24e6)
        self.assertEqual(extra['operating_revenue']['cellIndex'], 1)
        missing = not_applicable(doc, '2024Q3', '601398', extra)
        self.assertEqual(set(missing), {'operating_cost','total_revenue'})
        self.assertFalse(missing['operating_cost']['verifiedVendorNull'])
        self.assertFalse(not_applicable(doc, '2024Q3', '600519', {}))

    def test_bank_and_group_separate(self):
        doc = '''合并及银行资产负债表
单位：人民币百万元
本集团 本行
2024年 2023年 2024年 2023年
资产总计 100 90 70 60
股东权益合计 32 23 22 20
少数股东权益 2 3 - -'''
        extra = recover({'4':doc}, '2024Q4','601939',{})
        self.assertEqual(extra['parent_equity']['value'], 30e6)
        self.assertEqual(extra['total_assets']['value'], 100e6)
        self.assertFalse(recover({'4':doc.replace('本集团 本行','本行 本集团')}, '2024Q4','601939',{}))
        self.assertFalse(recover({'4':doc.replace('本集团 本行','')}, '2024Q4','601939',{}))

    def test_summary_no_made_up_income_and_no_parent_contamination(self):
        doc = '''中期合并利润表
单位：元
2024年 2023年
一、营业总收入 255 812
五、净利润 23 27
归属于母公司股东的净利润 21 25
母公司利润表
2024年 2023年
营业收入 100 11
净利润 10 9'''
        values = recover({'7':doc}, '2024Q2', '601601',{'total_net_profit':{'value':23}})
        self.assertEqual(set(values),{'total_revenue','parent_net_profit'})
        self.assertEqual(values['parent_net_profit']['value'],21)
        self.assertFalse(not_applicable({'7':doc}, '2024Q2', '601601',values))
        self.assertFalse(recover({'7':doc.replace('单位：元','')},'2024Q2','601601',{}))
        self.assertFalse(recover({'7':doc.replace('2024年 2023年','2023年 2024年')},'2024Q2','601601',{}))

    def test_no_quarter_only_or_unconfirmed_four_column_read(self):
        doc = '''未经审计合并利润表
单位：百万元
2024年7-9月 2023年7-9月
净利润 80 72'''
        self.assertFalse(recover({'2':doc},'2024Q3','600036',{}))
        doc = doc.replace('2024年7-9月 2023年7-9月','截至9月30日止 1-9月期间 7-9月期间\n2024年 2023年 2024年 2023年')
        self.assertFalse(recover({'2':doc},'2024Q3','600036',{}))
        result = recover({'2':doc+' 19 18'},'2024Q3','600036',{})
        self.assertEqual(result['total_net_profit']['value'],80e6)

    def test_conflicting_amounts_and_missing_minorities(self):
        doc = '''合并利润表
单位：元
2024年 2023年
净利润 15 13
少数股东损益 - -'''
        self.assertNotIn('parent_net_profit', recover({'1':doc},'2024Q4','000001',{}))
        self.assertFalse(recover({'1':doc,'2':doc.replace('15 13','18 13')},'2024Q4','000001',{}))

    def test_group_and_bank_with_eight_columns(self):
        doc = '''合并及银行利润表(续)
截至2024年9月30日止九个月
以人民币百万元列示
本集团 本行
止九个月 止三个月 止九个月 止三个月
2024年 2023年 2024年 2023年 2024年 2023年 2024年 2023年
五、 净利润 155 122 42 32 125 100 35 29
归属于本行股东的净利润 145 110 37 31 125 100 35 29
少数股东损益 10 12 5 1 - - - -'''
        values = recover({'15':doc},'2024Q3','601939',{})
        self.assertEqual(values['parent_net_profit']['value'],145e6)
        self.assertEqual(values['total_net_profit']['columnCount'],8)
        self.assertEqual(values['total_net_profit']['cellIndex'],0)
        self.assertFalse(recover({'15':doc.replace('本集团 本行','本行 本集团')},'2024Q3','601939',{}))


if __name__ == '__main__':
    unittest.main()
