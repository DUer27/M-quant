"""经济权益合并的有界合成测试；不生成真实回测收益。"""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from annual_completion_economics import canonical_events


CODE='600188'
MASTER={'targetCodes':[CODE],'aliases':[],
    'records':[{'code':CODE,'listed_date':'2000-01-01','delisted_date':None,'exchange':'sh'}]}


def main_row(period,profile):
    return {'SECURITY_CODE':CODE,'EX_DIVIDEND_DATE':'2023-07-17','EQUITY_RECORD_DATE':'2023-07-14',
        'PAY_CASH_DATE':'2023-07-17','NOTICE_DATE':'2023-07-10','ASSIGN_PROGRESS':'实施方案',
        'REPORT_DATE':period,'IMPL_PLAN_PROFILE':profile,'INFO_CODE':'synthetic-test-only'}


def bulk_row():
    return {'SECURITY_CODE':CODE,'EX_DIVIDEND_DATE':'2023-07-17','EQUITY_RECORD_DATE':'2023-07-14',
        'NOTICE_DATE':'2023-07-10','PRETAX_BONUS_RMB':30.7,'BONUS_RATIO':5,'IT_RATIO':0,
        'REPORT_DATE':'2022-12-31','IMPL_PLAN_PROFILE':'10送5派30.7元'}


class EconomicAssemblyTests(unittest.TestCase):
    def call(self,main,official=None):
        with tempfile.TemporaryDirectory() as temp:
            folder=Path(temp)
            if official is not None:
                target=folder/'cninfo-dividends'/f'{CODE}.json'
                target.parent.mkdir()
                target.write_text(json.dumps({'complete':True,'sourceSha256':'synthetic-test-only','rows':official}),encoding='utf-8')
            with patch('annual_completion_economics.WORK',folder):
                return canonical_events(MASTER,{'rows':main},{'rows':[bulk_row()]})

    def test_annual_plus_special_cash_is_confirmed_then_combined_once(self):
        main=[main_row('2022年报','10送5派30.7元'),main_row('2022特别分配','10派12.3元')]
        official=[{'F020D':'2023-07-17','F018D':'2023-07-14','F010N':5,'F011N':0,'F012N':30.7,'F044V':'年度分红'},
                  {'F020D':'2023-07-17','F018D':'2023-07-14','F010N':0,'F011N':0,'F012N':12.3,'F044V':'特别分红'}]
        rows,protected,corrections=self.call(main,official)
        self.assertEqual(len(rows),1)
        self.assertEqual(rows[0]['PRETAX_BONUS_RMB'],'43.00')
        self.assertEqual(rows[0]['BONUS_RATIO'],'5.0')
        self.assertEqual(rows[0]['sourceNormalizationIssues'],[])
        self.assertTrue(corrections[0]['cninfoConfirmed'])
        self.assertEqual(protected,[])

    def test_duplicate_same_period_is_not_an_extra_distribution(self):
        row=main_row('2022年报','10送5派30.7元')
        rows,_,_=self.call([row,dict(row)])
        self.assertEqual(rows[0]['PRETAX_BONUS_RMB'],'30.70')
        self.assertEqual(rows[0]['normalizedEconomicEvidence']['mainComponents'],1)

    def test_additional_unconfirmed_cash_remains_unresolved(self):
        rows,_,_=self.call([main_row('2022年报','10送5派30.7元'),main_row('2022特别分配','10派12.3元')])
        self.assertTrue(any('尚未获得独立' in reason for reason in rows[0]['sourceNormalizationIssues']))

    def test_reorganization_is_not_normal_bonus_to_every_shareholder(self):
        rows,protected,_=self.call([main_row('2023重整计划','10转20元')])
        self.assertEqual(rows,[])
        self.assertEqual(len(protected),1)
        self.assertIn('定向转增',protected[0]['reason'])


if __name__=='__main__':
    unittest.main()
