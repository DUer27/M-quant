import unittest

if __package__:
    from .financial_indicator_math import INDICATOR_FIELDS, financial_indicators, lookup_quarter_shares
else:
    from financial_indicator_math import INDICATOR_FIELDS, financial_indicators, lookup_quarter_shares


class SingleQuarterIndicators(unittest.TestCase):
    def setUp(self):
        self.current = dict(period='2023Q2', total_assets=1200, parent_equity=600,
                            total_revenue=200, operating_revenue=160, operating_cost=90,
                            total_net_profit=34, parent_net_profit=30, net_cash_operate=3,
                            basic_eps=12, quarter_end_shares=100)
        self.previous = dict(period='2023Q1', total_assets=800, parent_equity=400,
                             total_revenue=80, operating_revenue=60, operating_cost=30,
                             total_net_profit=14, parent_net_profit=12, net_cash_operate=10,
                             basic_eps=4, quarter_end_shares=50)
        self.year = dict(period='2022Q2', total_revenue=180, total_net_profit=-15)
        self.year_previous = dict(period='2022Q1', total_revenue=80, total_net_profit=-5)

    def calculate(self):
        return financial_indicators(self.current, self.previous, self.year, self.year_previous)

    def test_eight_fields_separate_parent_total_revenue_and_cash(self):
        result = self.calculate()
        self.assertEqual(tuple(result), INDICATOR_FIELDS)
        expected = dict(roe=3.6, roa=2, net_profit_margin=20, gross_profit_margin=40,
                        inc_total_revenue_year_on_year=20, inc_net_profit_year_on_year=300,
                        eps=0.18, ocf_to_revenue=-7)
        for name in expected:
            self.assertAlmostEqual(result[name], expected[name], msg=name)

    def test_first_quarter_never_subtracts_previous_annual_flows(self):
        self.current.update(period='2024Q1')
        self.previous.update(period='2023Q4')
        self.year.update(period='2023Q1')
        self.year_previous.clear()
        values = self.calculate()
        self.assertEqual(values['eps'], 0.3)
        self.assertEqual(values['roe'], 6)
        self.assertAlmostEqual(values['roa'], 3.4)
        self.assertAlmostEqual(values['inc_net_profit_year_on_year'], 49 / 15 * 100)
        self.previous.clear()
        self.assertEqual(self.calculate()['eps'], 0.3)
        self.assertIsNone(self.calculate()['roe'])

    def test_fourth_quarter_requires_exact_previous_in_both_years(self):
        self.current.update(period='2023Q4')
        self.previous.update(period='2023Q3')
        self.year.update(period='2022Q4')
        self.assertIsNone(self.calculate()['inc_total_revenue_year_on_year'])
        self.assertAlmostEqual(self.calculate()['eps'], 0.18)
        self.year_previous.update(period='2022Q3')
        self.assertEqual(self.calculate()['inc_net_profit_year_on_year'], 300)
        self.previous.update(period='2022Q3')
        self.assertFalse(any(x is not None for x in self.calculate().values()))

    def test_missing_and_nonfinite_are_local_and_no_zero_imputation(self):
        self.current.update(operating_cost=None, parent_net_profit=float('inf'),
                            net_cash_operate=float('nan'), total_assets=True)
        values = self.calculate()
        for field in ('gross_profit_margin', 'roe', 'eps', 'ocf_to_revenue', 'roa'):
            self.assertIsNone(values[field])
        self.assertAlmostEqual(values['net_profit_margin'], 20)
        self.assertEqual(values['inc_net_profit_year_on_year'], 300)

    def test_zero_numerators_valid_zero_denominators_missing(self):
        self.current.update(operating_revenue=60, parent_net_profit=12,
                            total_assets=-800, total_net_profit=14)
        self.year.update(total_net_profit=-5, total_revenue=70)
        values = self.calculate()
        self.assertEqual(values['eps'], 0)
        self.assertEqual(values['roe'], 0)
        for field in ('net_profit_margin', 'gross_profit_margin', 'ocf_to_revenue', 'roa',
                      'inc_net_profit_year_on_year', 'inc_total_revenue_year_on_year'):
            self.assertIsNone(values[field])

    def test_eps_requires_shares_or_verified_diluted_value(self):
        del self.current['quarter_end_shares']
        self.current.update(paid_in_capital=50, quarter_eps=0.16)
        self.assertIsNone(self.calculate()['eps'])
        self.current.update(share_par_value=0.5)
        self.assertEqual(self.calculate()['eps'], 0.18)
        del self.current['share_par_value']
        self.current.update(quarter_eps_verified=True)
        self.assertEqual(self.calculate()['eps'], 0.16)

    def test_empty_reports_and_malformed_period(self):
        for report in (None, {}, {'period': '2023Q5'}):
            self.assertEqual(financial_indicators(report, {}, {}, {}), dict.fromkeys(INDICATOR_FIELDS))


class HistoricalShares(unittest.TestCase):
    def setUp(self):
        self.events = [
            dict(effective='2023-03-31', published='2023-04-12', shares=50),
            dict(effective='2023-06-30', published='2023-08-17', shares=80),
            dict(effective='2023-07-10', published='2023-07-11', shares=100),
            dict(effective='2023-06-30', published='2023-09-21', shares=85),
        ]

    def query(self, published):
        return lookup_quarter_shares({'000001': self.events}, '000001', '2023Q2', published)

    def test_effective_and_published_dates_both_binding(self):
        self.assertFalse(self.query('2023-05-01'))
        self.assertEqual(self.query('2023-08-16')['quarter_end_shares'], 50)
        self.assertEqual(self.query('2023-08-17')['quarter_end_shares'], 80)
        self.assertEqual(self.query('2023-09-21')['quarter_end_shares'], 85)

    def test_duplicate_conflict_and_invalid_amount_block(self):
        self.events.append(dict(effective='2023-06-30', published='2023-08-17', shares=99))
        self.assertFalse(self.query('2023-08-18'))
        self.events.append(dict(effective='2023-06-30', published='2023-08-19', shares=0))
        self.assertFalse(self.query('2023-08-20'))

    def test_special_report_evidence_binds_only_to_its_own_period(self):
        events = [dict(effective='2023-03-31', published='2023-04-09', shares=60),
                  dict(effective='2023-06-30', published='2023-08-10', shares=65, period='2023Q2')]
        history = {'000001': events}
        self.assertEqual(lookup_quarter_shares(history,'000001','2023Q2','2023-08-09')['quarter_end_shares'],60)
        self.assertEqual(lookup_quarter_shares(history,'000001','2023Q2','2023-08-10')['quarter_end_shares'],65)
        self.assertEqual(lookup_quarter_shares(history,'000001','2023Q3','2023-10-15')['quarter_end_shares'],60)


if __name__ == '__main__':
    unittest.main()
