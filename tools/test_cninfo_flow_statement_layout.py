import unittest

from cninfo_flow_statement_layout import recover


def fill(text, period='2022Q4', items=None):
    return recover({'12': text}, period, '600000', items or {})


class TestConsolidatedLayout(unittest.TestCase):
    def test_column_year_and_ytd(self):
        s = """合并利润表
2022年1—9月 单位：百万元
项目 2022年第三季度（7-9月） 2021年第三季度（7-9月）
截至2022年9月30日止9个月期间 截至2021年9月30日止9个月期间
一、营业总收入 11 9 30 25
其中：营业成本 6 5 16 14
净利润 4 2 9 8
归属于母公司股东的净利润 3 2 7 7
少数股东损益 1 0 2 1"""
        r = fill(s, '2022Q3')
        self.assertEqual(r['total_revenue']['value'], 30000000)
        self.assertEqual(r['parent_net_profit']['value'], 7000000)
        self.assertEqual(r['operating_cost']['cellIndex'], 2)
        self.assertNotIn('operating_revenue',r)
        self.assertFalse(fill(s.replace('止9个月期间', '止3个月期间'), '2022Q3'))

    def test_split_and_note(self):
        s = """2、合并年初到报告期末利润表
单位：元 项目 附注 本期发生额 上期发生额
其中：营业收入 七-39 101 92
其中：营业成本 十一、七、61 56 45
五、净利润（净亏损以
“
－
”
号
填列） 38 40
1．归属于母公司股东的
净利润（净亏损以“-”号填
列）
34 39
2.少数股东损益 4 1"""
        r = fill(s,'2022Q3')
        self.assertEqual(r['total_net_profit']['value'],38)
        self.assertEqual(r['parent_net_profit']['value'],34)
        self.assertEqual(r['operating_cost']['value'],56)
        self.assertEqual(r['operating_revenue']['page'],12)
        self.assertNotIn('total_revenue', r)
        self.assertNotIn('parent_net_profit', fill(s.replace('4 1\n','4 1\n').replace('损益 4','损益 9'),'2022Q3'))

    def test_signed(self):
        s = """2022年度合并及公司利润表
金额单位为人民币千元
项目 附注 2022年度 2021年度 2022年度 2021年度
合并 合并 公司 公司
营业收入 四(48) 100 50 60 70
减：营业成本 四(48) ( 70 ) (30) (45) (55)
管理费用 (8) (7) (5) (4)
销售费用 (4) (3) (2) (1)
净利润/(亏损) 18 10 7 9"""
        r = fill(s)
        self.assertEqual(r['operating_cost']['value'],70000)
        self.assertEqual(r['operating_cost']['presentedValue'],-70000)
        self.assertEqual(r['total_net_profit']['value'],18000)
        self.assertNotIn('operating_cost',fill(s.replace('管理费用','其他收益')))
        self.assertFalse(fill(s.replace('合并 合并 公司 公司','公司 公司 合并 合并')))

    def test_net_cash(self):
        s = """合并现金流量表
单位：元 项目 附注 2022年 2021年
经营活动产生的现金流量
经营活动现金流入小计 300 150
经营活动现金流出小计 (210) (60)
经营活动产生/(使用)的现金流量净额 四(65)(a) 90 90"""
        r = fill(s)
        self.assertEqual(r['net_cash_operate']['value'],90)
        self.assertFalse(fill(s.replace('210','209')))
        self.assertFalse(fill(s.replace('合并','母公司')))
        self.assertFalse(fill(s.replace('单位：元','')))
        self.assertFalse(fill(s,items=r))

    def test_reverse_order_and_no_overwrite(self):
        s = """合并利润表
单位：万元 2021年度 2022年度
营业收入 50 70
营业成本 20 40
母公司利润表
单位：万元 2021年度 2022年度
营业总收入 40 40"""
        expected = fill(s,items={'operating_cost':{'value':400000}})
        self.assertEqual(set(expected),{'operating_revenue'})
        self.assertEqual(expected['operating_revenue']['value'],700000)
        self.assertFalse(fill(s,items={'operating_cost':{'value':90}}))


if __name__ == '__main__':
    unittest.main()
