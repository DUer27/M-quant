import unittest

from parse_cninfo_consolidated import parse
from build_cninfo_pit_candidates import available_period,offset,candidate,reconcile


class ConsolidatedTests(unittest.TestCase):
    def test_minority_reconciliation_requires_explicit_value(self):
        p="""合并利润表
单位：千元
项目 2024年度 2023年度
净利润 500 400"""
        self.assertNotIn('parent_net_profit',parse({1:p},'2024Q4')['items'])
        r=parse({1:p+'\n少数股东损益 (50) 20'},'2024Q4')['items']
        self.assertEqual(r['parent_net_profit']['value'],550000)
        self.assertEqual(r['parent_net_profit']['derivedFrom'],['total_net_profit','minority_profit'])

    def test_column_note_continuation(self):
        page="""合并现金流量表
2022年 1-6月 人民币百万元
附注五 2022年 1-6月
2021年 1-6月
经营活动产生的现金流量净额 47 103,177
6,332
母公司现金流量表
人民币百万元
2022年 2021年
经营活动产生的现金流量净额 1 2"""
        record=parse({'69':page},'2022Q2')['items']['net_cash_operate']
        self.assertEqual(record['value'],103177000000)
        self.assertEqual(record['page'],69)

    def test_postfixed_title_and_parent(self):
        p="""项目 附注 2024 年度 2023 年度
其中：营业收入 七、61 69,032,666,856.95 57,684,349,587.96
合并利润表
2024 年 1—12 月
单位 : 元 币种 : 人民币"""
        q="""项目 附注 2024 年度 2023 年度
一、营业收入 十九、4 29,379,496.03 39,920,194.22
母公司利润表
2024 年 1—12 月
单位 : 元 币种 : 人民币
公司负责人：某人"""
        self.assertEqual(parse({116:p,118:q},'2024Q4')['items']['operating_revenue']['value'],69032666856.95)

    def test_cost_presentation_and_signed_profit(self):
        p="""合并利润表
单位：元 项目 2024年度 2023年度
减：营业成本 (200) (400)
管理费用 (11) (15)
净利润 (4) 6"""
        self.assertNotIn('operating_cost',parse({1:p},'2024Q4')['items'])
        r=parse({1:p+'\n销售费用 -31 -26'},'2024Q4')['items']
        self.assertEqual(r['operating_cost']['value'],200)
        self.assertEqual(r['operating_cost']['presentedValue'],-200)
        self.assertEqual(r['total_net_profit']['value'],-4)

    def test_three_column_opening_and_wrapped_label(self):
        p="""合并资产负债表
单位：千元
项目 2024年6月30日 2024年1月1日 2023年12月31日
归属于母公司所有者权益（或股东权益）合
计
1,800 1,600 1,590"""
        self.assertEqual(parse({1:p},'2024Q2')['items']['parent_equity']['value'],1800000)

    def test_q3_cumulative(self):
        p="""合并年初到报告期末利润表
单位：元
项目 本期发生额 上期发生额
营业收入 10 12
本公司2023年第三季度报告"""
        self.assertEqual(parse({1:p},'2023Q3')['items']['operating_revenue']['value'],10)
        self.assertNotIn('operating_revenue',parse({1:p.replace('年初到报告期末','')},'2023Q3')['items'])

    def test_edition_disagreement_and_missing(self):
        v={'parent_net_profit':{'value':1},'total_assets':{'value':2}}
        w={'parent_net_profit':{'value':0}}
        common,err=reconcile([v,w])
        self.assertFalse(common)
        self.assertEqual((err['parent_net_profit'],err['total_assets']),('conflict','missing'))

    def test_never_select_same_day_announcement(self):
        entries=[('2022-10-27','2022Q3'),('2023-04-15','2022Q4'),('2023-04-15','2023Q1')]
        self.assertIsNone(available_period(entries,'2022-10-27'))
        self.assertEqual(available_period(entries,'2023-04-15'),'2022Q3')
        self.assertEqual(available_period(entries,'2023-04-17'),'2023Q1')
        self.assertEqual(offset('2023Q1',1),'2022Q4')

    def test_no_future_baseline(self):
        rows={('A','2023Q1'):dict(period='2023Q1',publishedDate='2023-04-01',parent_net_profit=50,parent_equity=250),
              ('A','2022Q4'):dict(period='2022Q4',publishedDate='2023-04-16',parent_equity=250)}
        self.assertIsNone(candidate(rows,('A','2023Q1'))['roe'])


if __name__=='__main__':
    unittest.main()

