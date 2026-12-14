import unittest

from cninfo_balance_evidence import highlights, reparse, verify_profit_row, ownership_profit
from cninfo_flow_statement_layout import _row


class AdditionalEvidenceTests(unittest.TestCase):
    def test_money_per_share_is_not_statement_unit(self):
        text="""主要财务指标
单位：人民币百万元
基本每股收益（人民币元） 0.5 0.6
本报告期末 上年度末 增减(%)
总资产 1,200 1,000 20.00
归属于上市公司股东的净资产 480 400 20.00"""
        self.assertEqual(highlights({'1':text},'2024Q2',{})['total_assets']['value'],1.2e9)
        self.assertFalse(highlights({'1':text.replace('单位：人民币百万元','')},'2024Q2',{}))
        self.assertFalse(highlights({'1':text.replace('1,200','1,250')},'2024Q2',{}))

    def test_single_company_table_cannot_continue_group(self):
        text="""未经审计合并利润表
2024年 2023年 单位：元
营业收入 450 400
未经审计利润表
2024年 2023年 单位：元
营业成本 30 20"""
        raw=reparse({'2':text},'2024Q2',{})
        self.assertEqual(raw['operating_revenue']['value'],450)
        self.assertNotIn('operating_cost',raw)

    def test_document_wide_unit(self):
        text={'1':'财务报表及附注的单位为：千元\n1、合并资产负债表\n2024年 2023年\n资产总计 550 450',
              '3':'2．合并利润表\n2024年 2023年\n营业收入 250 150'}
        self.assertEqual(reparse(text,'2024Q4',{})['operating_revenue']['value'],250000)

    def test_partial_note_numbers(self):
        self.assertIsNone(_row('营业收入 四 ( 4 1',2,0,True))

    def test_total_must_match_existing_evidence(self):
        src=dict(page=2,unit='千元',cellIndex=0,order='current_comparison',sourceTitle='合并利润表')
        items={'parent_net_profit':dict(src,value=350000),'minority_profit':dict(src,value=-5000)}
        self.assertEqual(verify_profit_row({'2':'四、净利润 345 346'},items)['total_net_profit']['value'],345000)
        self.assertFalse(verify_profit_row({'2':'四、净利润 350 346'},items))

    def test_separate_equity_holders(self):
        src=dict(page=2,unit='千元',line='营业总收入 1800 1600',order='current_comparison',sourceTitle='合并利润表')
        body="""营业总收入 1800 1600
五、净利润 350 300
1.归属于母公司股东的净利润 300 280
2.归属于母公司其他权益工具持有者的净利润 20 10
3.少数股东损益 30 10"""
        items={'total_revenue':src}
        self.assertEqual(ownership_profit({'2':body},'2024Q1',items)['total_net_profit']['value'],350000)
        self.assertFalse(ownership_profit({'2':body.replace('30 10','35 10')},'2024Q1',items))

