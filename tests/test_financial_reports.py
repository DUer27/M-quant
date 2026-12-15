"""Synthetic fixtures only. No networking or platform files."""
import sys
import unittest
from pathlib import Path
from decimal import Decimal

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import financial_reports as fr


def field(label, value, key='id'):
    return dict(item_title=label, item_field=key, item_value=value)


class ReportTests(unittest.TestCase):
    def setUp(self):
        self.date = '2025-03-31'
        def statement(*fields):
            return dict(rType='合并期末', rCurrency='CNY', publish_date='20250425', data=list(fields))
        self.b = statement(field('资产总计', 100), field('负债合计', 60), field('股东权益', '', ''),
                           field('股东权益', 40), field('负债及股东权益总计', 100))
        self.i = statement(field('营业总收入', 100), field('营业收入', 91), field('归属于母公司的净利润', -5),
                           field('基本每股收益', '0.30'))
        self.c = statement(field('经营活动产生的现金流量净额', 0))
        self.q = dict(TOTALOPERATEREVE=100, PARENTNETPROFIT=-5, EPSJB='0.30')
        self.p = dict(**self.q, CURRENCY='CNY', NOTICE_DATE='20250425', ROEJQ='1.230')
        self.rows = dict(balance=self.b, income=self.i, cash=self.c, period=self.p, quarter=self.q)

    def check(self, expected=True, previous=None):
        series = {t: {self.date: row} for t, row in self.rows.items()}
        if previous:
            series['period']['2025-03-31'] = previous
        audit, result = fr.verify(self.date, series, '2025-12-31')
        self.assertEqual(audit['ok'], expected, audit)
        return audit, result

    def test_recover_and_keep_zero(self):
        a, r = self.check()
        self.assertEqual(a['duplicates'][0]['action'], '恢复')
        self.assertEqual(r['metrics']['股东权益'], 40)
        self.assertEqual(r['metrics']['经营现金流净额'], 0)
        self.assertEqual(r['metrics']['累计营收'], 100)
        self.assertEqual(r['metrics']['加权净资产收益率'], Decimal('1.23'))

    def test_conflict_and_same_values(self):
        self.i['data'] += [field('利息收入', '10'), field('利息收入', '11', 'other'), field('营业收入', '91.0')]
        a, r = self.check()
        self.assertIsNone(r['tables']['income']['利息收入'])
        self.assertEqual(r['tables']['income']['营业收入'], 91)
        self.assertCountEqual([d['action'] for d in a['duplicates']], ['恢复', '隔离', '合并'])
        self.i['data'].append(field('营业总收入', 91))
        self.check(False)

    def test_missing_is_not_zero(self):
        self.c['data'][0]['item_value'] = '--'
        self.check(False)
        self.rows.pop('cash')
        self.check(False)

    def test_units_and_currency(self):
        self.p['TOTALOPERATEREVE'] = '0.01'
        a, _ = self.check(False)
        self.assertIn('10000 倍', str(a['errors']))
        self.p['TOTALOPERATEREVE'] = 100
        self.p['CURRENCY'] = 'USD'
        self.check(False)
        self.p['CURRENCY'] = 'CNY'
        self.c['data'][0]['item_unit'] = '万元'
        self.check(False)

    def test_eps_and_invalid_ratio_are_isolated(self):
        self.p.update(EPSJB=3, ROEJQ='4.1%')
        a, r = self.check()
        self.assertIn('10 倍', str(a['warnings']))
        for t in ['quarter', 'period']:
            self.assertIsNone(r['tables'][t]['EPSJB'])
        self.assertIsNone(r['metrics']['基本每股收益'])
        self.assertIsNone(r['metrics']['加权净资产收益率'])

    def test_difference_and_balance(self):
        self.p['PARENTNETPROFIT'] = '-5.01'
        self.check()
        self.p['PARENTNETPROFIT'] = '-5.011'
        a, _ = self.check(False)
        self.assertEqual(a['checks'][4]['delta'], Decimal('0.011'))
        self.p['PARENTNETPROFIT'] = -5
        self.b['data'][1]['item_value'] = '59'
        self.check(False)

    def test_quarter_requires_adjacent_cumulative(self):
        self.date = '2025-06-30'
        for t in fr.SINA:
            self.rows[t]['publish_date'] = '20250801'
        self.p['NOTICE_DATE'] = '20250801'
        self.q.update(TOTALOPERATEREVE=30, PARENTNETPROFIT=-7)
        self.check(False)
        prior = dict(CURRENCY='CNY', TOTALOPERATEREVE=70, PARENTNETPROFIT=2)
        self.check(previous=prior)
        self.q['TOTALOPERATEREVE'] = 100
        self.check(False, prior)

    def test_notice_dates(self):
        for v in [None, '20250228', '20260401', '20250230']:
            self.p['NOTICE_DATE'] = v
            self.check(False)
        self.p['NOTICE_DATE'] = '20250401'
        a, r = self.check()
        self.assertEqual(r['notice'], '2025-04-25')
        self.assertTrue(a['warnings'])

    def test_identity_paging_and_duplicates(self):
        row = dict(SECUCODE='600000.SH', SECURITY_CODE='600000', REPORT_DATE='2025-03-31 00:00:00')
        for code, pages, rows in [('600519', 1, [row]), ('600000', 2, [row]), ('600000', 1, [row, row])]:
            with self.assertRaises(fr.QualityError):
                fr.index_response(code, 'period', dict(result=dict(count=len(rows), pages=pages, data=rows)))
        with self.assertRaises(fr.QualityError):
            fr.loads('{"a": 1, "a": 2}')


if __name__ == '__main__':
    unittest.main()
