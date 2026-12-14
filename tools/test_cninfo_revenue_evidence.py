import unittest

if __package__:
    from .cninfo_revenue_evidence import recover, SALES, TOTAL
else:
    from cninfo_revenue_evidence import recover, SALES, TOTAL


class RevenueEvidence(unittest.TestCase):
    def setUp(self):
        self.title = '合并利润表\n2024年度 单位：人民币千元\n附注 2024年 2023年\n'
        self.sales = '一、营业收入 30 1,240 930'
        self.cost = '减：营业成本 30 1,000 800'
        self.pages = {'1': '制造企业股份有限公司', '7': self.title + self.sales + '\n' + self.cost + '\n税金及附加 4 3'}
        self.base = dict(page=7, unit='千元', order='current_comparison', sourceTitle='合并利润表', cellIndex=0)
        self.items = {SALES: dict(self.base, line=self.sales, value=1240000),
                      'operating_cost': dict(self.base, line=self.cost, value=1000000)}

    def test_single_industrial_revenue(self):
        row = recover(self.pages, '2024Q4', '000063', self.items)[TOTAL]
        self.assertEqual(row['value'], 1240000)
        self.assertEqual(row['costLine'], self.cost)
        self.assertNotIn(TOTAL, self.items)

    def test_independent_summary(self):
        self.pages['7'] = self.pages['7'].replace('营业收入', '营业总收入')
        self.items[TOTAL] = self.items.pop(SALES)
        self.items[TOTAL]['line'] = self.sales.replace('营业收入', '营业总收入')
        self.assertFalse(recover(self.pages, '2024Q4', '000002', self.items))
        self.pages['2'] = '主要会计数据\n营业收入（千元） 1,240 930'
        self.assertEqual(recover(self.pages, '2024Q4', '000002', self.items)[SALES]['summary']['page'], 2)
        self.pages['2'] = '主要会计数据\n营业收入（元） 1,240 930'
        self.assertFalse(recover(self.pages, '2024Q4', '000002', self.items))

    def test_incomplete_or_financial(self):
        for text in ['利息收入 30 40', '已赚保费 20 30', '投资收益', '母公司利润表']:
            pages = {'7': self.pages['7'].replace(self.cost, text + '\n' + self.cost)}
            self.assertFalse(recover(pages, '2024Q4', '000001', self.items))
        self.pages['1'] = '中国银行股份有限公司'
        self.assertFalse(recover(self.pages, '2024Q4', '601988', self.items))

    def test_explicit_revenue_components_are_not_equal(self):
        total = '一、营业总收入 1,270 970'
        for line in ('其中：营业收入 注释 52 1,240 930', '其中：营业收入 1,240 930 六、（四十三）',
                     '其中：营业收入\n七、52\n1,240 930'):
            pages = {'7': self.title + total + '\n' + line + '\n利息收入 30 40'}
            items = {TOTAL: dict(self.base, line=total, value=1270000)}
            self.assertEqual(recover(pages, '2024Q4', '600048', items)[SALES]['value'], 1240000)

    def test_reject_inconsistent_value_stale_period_or_parent_scope(self):
        self.assertFalse(recover(self.pages, '2025Q4', '000063', self.items))
        self.assertFalse(recover(self.pages, '2024Q3', '000063', self.items))
        parent = {'7': self.pages['7'].replace('合并利润表', '母公司利润表')}
        self.assertFalse(recover(parent, '2024Q4', '000063', self.items))
        self.items[SALES]['value'] = 1240
        self.assertFalse(recover(self.pages, '2024Q4', '000063', self.items))


if __name__ == '__main__':
    unittest.main()
